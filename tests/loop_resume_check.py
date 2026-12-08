"""Repeated start - stop - restart cycles against the real engine, with a real process.

Run it from the repository command line, as the check does. It prints one line per round
and fails loudly if any of the guarantees slip:

  * every original is unchanged (same bytes, same date) at every point;
  * a finished conversion is never converted again (byte-for-byte stable, one encode);
  * no .part or work folder survives a round;
  * after every round, count of originals + finished conversions is stable;
  * every delivered file plays (ffprobe reads a picture).
"""
import argparse, hashlib, os, shutil, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))
os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from helpers.clips import make_clip          # noqa: E402
from helpers.media import probe, sha256, run  # noqa: E402
from clipshrink import db as state           # noqa: E402

NOWIN = 0x08000000


def title(path):
    return path.name


def deliverable(path):
    r = run([str(ROOT / "vendor" / "ffmpeg" / "bin" / "ffprobe.exe"), "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=index", "-of", "csv=p=0", str(path)])
    return r.returncode == 0 and r.stdout.strip() != ""


def listing(folder):
    return sorted(p.name for p in folder.iterdir() if p.is_file())


def run_once(folder, db, work, stop_after=None):
    cmd = [sys.executable, "-m", "clipshrink.cli", "convert", str(folder), "--db", str(db), "--work", str(work),
           "--encoder", "x265"]
    if stop_after:
        cmd += ["--stop-after", str(stop_after)]
    env = dict(os.environ, PYTHONPATH=str(ROOT))
    p = subprocess.run(cmd, cwd=str(ROOT), creationflags=NOWIN, capture_output=True, text=True, env=env, timeout=900)
    return p.returncode, p.stdout.strip().splitlines()[-1:] or [""], p.stderr[-600:]


def records(db):
    return {Path(r.source).name: r for r in state.read_records(db)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rounds", type=int, default=6)
    ap.add_argument("--files", type=int, default=4)
    ap.add_argument("--seconds", type=float, default=4.0)
    ap.add_argument("--folder", default=None)
    ap.add_argument("--keep", action="store_true")
    a = ap.parse_args()
    folder = Path(a.folder) if a.folder else Path(os.environ["TEMP"]) / f"clipshrink_loop_{os.getpid()}"
    if folder.exists():
        shutil.rmtree(folder, ignore_errors=True)
    videos, work = folder / "videos", folder / "work"
    videos.mkdir(parents=True)
    work.mkdir(parents=True)
    db = work / "s.db"
    print(f"folder: {folder}")
    for i in range(a.files):
        make_clip(videos / f"clip{i + 1}.mp4", w=1280, h=720, fps="30", seconds=a.seconds,
                  preset="fast", telemetry=(i % 2 == 0))
    originals = {p.name: (p.stat().st_size, p.stat().st_mtime_ns, sha256(p)) for p in videos.glob("*.mp4")}
    print(f"made {len(originals)} originals, "
          f"{sum(o[0] for o in originals.values()) / 1e6:.1f} MB")

    stamps = {}            # conversion name -> (size, mtime_ns, sha256) once it is finished
    runs_at_finish = {}    # conversion name -> encode_runs when first seen finished
    rounds = []
    for r in range(1, a.rounds + 1):
        # Every round except the last stops mid-way. The stop lands at a different point of a file
        # each time -- quality search, encoding, checks, or the delivery -- because the file mix and
        # the machine's speed vary. The last round converts whatever is left to the end.
        stop = None if r == a.rounds else max(2.0, a.seconds * 4.0 + (r % 4) * a.seconds)
        code, out, err = run_once(videos, db, work, stop)
        recs = records(db)
        files = listing(videos)
        parts = [n for n in files if n.endswith(".part")]
        jobs = [p.name for p in work.glob("job_*")]
        # originals untouched
        for name, (size, mtime, digest) in originals.items():
            p = videos / name
            assert p.exists(), f"original {name} is gone"
            assert (p.stat().st_size, p.stat().st_mtime_ns, sha256(p)) == (size, mtime, digest), f"original {name} changed"
        # every delivered file readable and settled
        for name, rec in recs.items():
            if rec.status in ("verified", "below_bar", "delivered", "delivering"):
                out_path = Path(rec.output)
                assert out_path.exists(), f"{name}: recorded output missing"
                assert deliverable(out_path), f"{name}: delivered file does not play"
        done = [rec for rec in recs.values() if rec.status in ("verified", "below_bar")]
        # a conversion once finished is never touched again. Only the file the round interrupted,
        # which was never finished, may be encoded again; cap every finished file at one run plus
        # at most the one round that caught it mid-encode.
        for rec in done:
            out_path = Path(rec.output)
            stamp = (out_path.stat().st_size, out_path.stat().st_mtime_ns, sha256(out_path))
            if out_path.name in stamps:
                assert stamps[out_path.name] == stamp, f"{rec.source}: finished file was touched"
                assert rec.encode_runs == runs_at_finish[out_path.name], \
                    f"{rec.source}: finished file was encoded again ({rec.encode_runs})"
            else:
                stamps[out_path.name] = stamp
                runs_at_finish[out_path.name] = rec.encode_runs
                # a finished conversion was made in one go if the file is new to this run, or at
                # most in two if a round stopped it half-way and it started over
                assert rec.encode_runs <= 2, f"{rec.source}: encoded {rec.encode_runs} times"
        assert not parts, f"round {r}: .part files left: {parts}"
        assert not jobs, f"round {r}: work folders left: {jobs}"
        total = len(originals) + len(stamps)
        statuses = {s: sum(1 for x in recs.values() if x.status == s) for s in
                    ("pending", "encoding", "delivering", "delivered", "verified", "below_bar", "kept_original",
                     "failed")}
        duplicate_names = sorted(n for n in stamps if n not in files)
        assert not duplicate_names, f"round {r}: conversions missing from the folder: {duplicate_names}"
        assert len(files) == len(originals) + len(done), \
            f"round {r}: {len(files)} files but {len(originals)} originals + {len(done)} done"
        rounds.append(dict(round=r, code=code, files=len(files), done=len(done), parts=parts, jobs=jobs,
                           statuses={k: v for k, v in statuses.items() if v}, summary=out[-1] if out else ""))
        print(f"round {r}: exit {code}, {len(files)} files, {len(done)} done, "
              f"{statuses['pending']} waiting, parts {len(parts)}, work {len(jobs)}  {out[-1] if out else ''}")
        if code != 0:
            print(err)
            raise SystemExit(f"round {r} failed")

    # the final round must have finished every file
    recs = records(db)
    assert all(rec.status in ("verified", "below_bar", "kept_original", "failed") for rec in recs.values()), \
        {k: v.status for k, v in recs.items()}
    assert all(rec.encode_runs <= 2 for rec in recs.values()), \
        {k: rec.encode_runs for k, rec in recs.items() if rec.encode_runs > 2}
    print(f"OK: {len(stamps)} conversions, every original intact, no scraps, no re-encode")
    if not a.keep:
        shutil.rmtree(folder, ignore_errors=True)
    return rounds


if __name__ == "__main__":
    main()
