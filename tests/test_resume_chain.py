"""The "start - stop - restart" chain, on a real batch with real processes.

Every test here answers one of the guarantees: a stop or a crash never loses a finished file,
never leaves a file that can't be opened, never changes an original, and a restart doesn't read
the whole batch again.
"""
import os, shutil, subprocess, sys, time
from pathlib import Path
from conftest import ROOT, copy_preserving
from helpers.media import NOWIN, probe, sha256, vstream


def statuses(db):
    from clipshrink.db import read_records
    return {Path(r.source).name: r for r in read_records(db)}


def spawn(folder, db, work, stop_after=None, stop_after_files=None):
    cmd = [sys.executable, "-m", "clipshrink.cli", "convert", str(folder), "--db", str(db), "--work", str(work),
           "--encoder", "x265"]
    if stop_after:
        cmd += ["--stop-after", str(stop_after)]
    if stop_after_files:
        cmd += ["--stop-after-files", str(stop_after_files)]
    return subprocess.Popen(cmd, cwd=str(ROOT), creationflags=NOWIN,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            env=dict(os.environ, PYTHONPATH=str(ROOT)))


def wait_for(cond, seconds=300):
    end = time.time() + seconds
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.05)
    raise AssertionError("timed out waiting")


def plays(path):
    try:
        p = probe(path)
    except AssertionError:
        return False
    return bool(vstream(p))


def beside(folder):
    return sorted(p.name for p in Path(folder).iterdir() if p.is_file())


def one_file_round(folder, db, work, already_done):
    """A batch that finishes exactly one more file and is then stopped between files."""
    code = spawn(folder, db, work, stop_after_files=already_done + 1).wait(timeout=400)
    assert code == 0, code


def test_stop_and_restart_cycles_never_redo_or_leave_scraps(get_clip, workspace):
    """Several rounds of start, stop mid-batch, and start again. After each round the folder holds
    the originals plus one more finished conversion, nothing half-written; the originals never
    change; a finished conversion is never encoded again; every delivered file plays."""
    v = workspace / "videos"
    names = [f"c{i}.mp4" for i in range(1, 4)]
    for n in names:
        copy_preserving(get_clip("gopro_like_1080p_telemetry"), v / n)
    originals = {p.name: (p.stat().st_size, p.stat().st_mtime_ns, sha256(p)) for p in v.glob("*.mp4")}
    db, work = workspace / "work" / "s.db", workspace / "work" / "t"
    finished = {}

    for round_no in range(1, 3):
        one_file_round(v, db, work, len(finished))
        recs = statuses(db)
        done = {Path(r.output).name: r for r in recs.values() if r.status in ("verified", "below_bar")}
        assert len(done) == len(finished) + 1, f"round {round_no}: expected one more file done, got {sorted(done)}"
        # the conversion that marched over from an earlier round was not touched
        for name, stamp in finished.items():
            out = v / name
            assert (out.stat().st_size, out.stat().st_mtime_ns, sha256(out)) == stamp, \
                f"round {round_no}: finished conversion {name} was re-encoded"
        for name, rec in done.items():
            assert rec.encode_runs == 1, f"{rec.source}: encoded {rec.encode_runs} times"
            finished[name] = (Path(rec.output).stat().st_size, Path(rec.output).stat().st_mtime_ns, sha256(rec.output))
        for name, (size, mtime, digest) in originals.items():
            p = v / name
            assert (p.stat().st_size, p.stat().st_mtime_ns, sha256(p)) == (size, mtime, digest), f"{name} changed"
        for name in done:
            assert plays(v / name), f"{name} cannot be opened"
        assert not [n for n in beside(v) if n.endswith(".part")], f"round {round_no}: scraps left"
        assert not [p for p in work.glob("job_*")], f"round {round_no}: work folders left"
        assert len([n for n in beside(v) if not n.endswith(".part")]) == len(names) + len(done)
        # the round really stopped with files still waiting
        left = [r for r in statuses(db).values() if r.status == "pending"]
        assert left, f"round {round_no}: nothing left to do, the stop didn't leave files waiting"

    # the last round is allowed to finish everything
    assert spawn(v, db, work).wait(timeout=600) == 0
    recs = statuses(db)
    assert all(r.status == "verified" for r in recs.values()), {k: (r.status, r.reason) for k, r in recs.items()}
    assert all(r.encode_runs == 1 for r in recs.values()), {k: r.encode_runs for k, r in recs.items()}
    assert len(beside(v)) == len(names) * 2 and not [n for n in beside(v) if n.endswith(".part")]


def test_a_hard_crash_keeps_finished_files_and_clears_scraps(get_clip, workspace):
    """No cleanup code runs at all: recovery has to find everything from the database and folders."""
    v = workspace / "videos"
    kind = get_clip("no_audio_no_telemetry")
    for n in ("a.mp4", "b.mp4", "c.mp4"):
        copy_preserving(kind, v / n)
    db, work = workspace / "work" / "s.db", workspace / "work" / "t"
    p = spawn(v, db, work)
    try:
        wait_for(lambda: db.exists() and statuses(db) and any(r.status == "verified" for r in statuses(db).values())
                 and any(r.status == "encoding" for r in statuses(db).values()))
    finally:
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True, creationflags=NOWIN)
        p.wait()
    done = [r for r in statuses(db).values() if r.status == "verified"]
    assert len(done) == 1
    finished = v / Path(done[0].output).name
    stamp = (finished.stat().st_size, finished.stat().st_mtime_ns, sha256(finished))
    p2 = spawn(v, db, work)
    assert p2.wait(timeout=500) == 0
    recs = statuses(db)
    assert all(r.status == "verified" for r in recs.values())
    # The file that was finished before the crash is encoded once. The one the crash interrupted
    # mid-encode genuinely lost its work, so it starts over: two encodes is its honest count,
    # and anything beyond two would mean a restart of work that was already safe.
    assert recs[Path(done[0].source).name].encode_runs == 1, "the finished file was re-encoded"
    assert all(r.encode_runs <= 2 for r in recs.values()), {k: r.encode_runs for k, r in recs.items()}
    assert (finished.stat().st_size, finished.stat().st_mtime_ns, sha256(finished)) == stamp
    assert len(beside(v)) == 6, beside(v)
    assert not [n for n in beside(v) if n.endswith(".part")]


def test_a_crash_after_the_checks_before_the_change_of_name_is_settled(workspace):
    """The narrowest moment: the file was checked and copied, its new name still not recorded.
    Recovery must recognise the delivered file instead of making a second one."""
    from clipshrink import db as state, engine
    v = workspace / "videos"
    src = v / "a.mp4"
    src.write_bytes(b"the original, never touched")
    out = v / "a_(h265).mp4"
    out.write_bytes(b"the finished conversion")
    os.utime(out, ns=(0, 1_600_000_000_000_000_000))
    st = out.stat()
    dbp, work = workspace / "work" / "s.db", workspace / "work" / "t"
    state.save(dbp, state.Record(source=str(src), status="delivering", output=str(out), output_size=st.st_size,
                                 output_mtime_ns=st.st_mtime_ns, warned=0, source_size=src.stat().st_size))
    engine.recover(dbp, work)
    rec = state.get(dbp, str(src))
    assert rec.status == "verified"
    assert engine.output_intact(rec), "the delivered file's size and date must be those it was given"
    assert rec.encode_runs == 0, "recovery must not start a conversion for a file already delivered"
    assert src.read_bytes() == b"the original, never touched"


def test_a_crash_before_the_change_of_name_leaves_nothing_and_restarts(workspace):
    """The other half: the .part exists, the record is still delivering. The .part must go, and the
    file must start again from the beginning."""
    from clipshrink import db as state, engine
    v = workspace / "videos"
    src = v / "a.mp4"
    src.write_bytes(b"the original")
    out = v / "a_(h265).mp4"
    part = Path(str(out) + ".part")
    part.write_bytes(b"an unopenable half")
    dbp, work = workspace / "work" / "s.db", workspace / "work" / "t"
    state.save(dbp, state.Record(source=str(src), status="delivering", output=str(out), output_size=12345,
                                 warned=1, source_size=src.stat().st_size))
    engine.recover(dbp, work)
    rec = state.get(dbp, str(src))
    assert rec.status == "pending"
    assert not part.exists(), "a half-written file must never survive a restart"
    assert not out.exists()
    assert src.read_bytes() == b"the original"


def test_scraps_without_any_record_are_cleared(workspace, qapp_instance, monkeypatch):
    """A .part from an interrupted delivery can outlive its record, e.g. after a crash before the
    first write. Starting the app must still clear it."""
    from PySide6.QtWidgets import QMessageBox
    from clipshrink import db as state
    from clipshrink.ui import MainWindow
    v = workspace / "videos"
    src = v / "a.mp4"
    src.write_bytes(b"x")
    part = v / "a_(h265).mp4.part"
    part.write_bytes(b"half")
    (workspace / "work" / "t" / "job_123").mkdir(parents=True)
    dbp = workspace / "work" / "s.db"
    state.save(dbp, state.Record(source=str(src), status="pending"))
    monkeypatch.setattr(QMessageBox, "question", lambda *a, **k: QMessageBox.No)
    w = MainWindow(db_path=dbp, work_dir=workspace / "work" / "t")
    w._offer_resume()
    assert not part.exists() and not (workspace / "work" / "t" / "job_123").exists()
    w.close()


def test_restarting_does_not_read_the_whole_batch(get_clip, workspace, monkeypatch):
    """Adding a batch whose files are all finished must not open a single one. What proves a file
    done is its record and the file's size and date, from one stat call each."""
    from clipshrink import engine, scan
    v = workspace / "videos"
    kind = get_clip("no_audio_no_telemetry")
    src = copy_preserving(kind, v / "a.mp4")
    db, work = workspace / "work" / "s.db", workspace / "work" / "t"
    first = engine.Converter(db_path=db, work_dir=work, encoder="x265")
    first.add_files([src])
    first.run()
    rec = first.record(src)
    assert rec.status == "verified"
    opened = []

    def no_reading(path):
        opened.append(str(path))
        raise AssertionError(f"a finished file was read again: {path}")

    def no_probe(path):
        opened.append(str(path))
        raise AssertionError(f"a finished file was probed again: {path}")

    for mod, name in ((engine, "sha256_file"), (scan, "probe_file"), (engine, "sha256_file")):
        monkeypatch.setattr(mod, name, no_probe if name == "probe_file" else no_reading, raising=True)
    started = time.time()
    again = engine.Converter(db_path=db, work_dir=work, encoder="x265")
    again.add_files([src])
    assert again.run()["pending"] == 0
    assert time.time() - started < 5.0, "restarting a finished batch took more than five seconds"
    assert not opened
    assert again.record(src).encode_runs == 1
