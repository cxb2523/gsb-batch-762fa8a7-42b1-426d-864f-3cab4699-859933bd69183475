"""Stage 3: the batch. One file at a time. Each file goes through
search -> encode -> build -> verify -> deliver, and originals are only read."""
import hashlib, os, shutil, threading, time
from dataclasses import dataclass
from pathlib import Path
from . import config, db, encode, label, mp4graft, reports, scan, tools
from .i18n import g

WEIGHTS = {"search": 0.15, "encode": 0.55, "verify": 0.30}


def _same_path(a, b):
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


def _free_name(dest, src=None):
    """The first name like `dest` with _2, _3 … that isn't taken. With `src`, a name whose `.part`
    already exists is skipped too, so an interrupted delivery's scrap can be found again under the
    name it was heading for."""
    dest, n = Path(dest), 2
    while True:
        cand = dest.with_name(f"{dest.stem}_{n}{dest.suffix}")
        if not cand.exists() and (src is None or not os.path.exists(str(cand) + ".part")):
            return cand
        n += 1


def sha256_file(path, checkpoint=None):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                return h.hexdigest()
            h.update(b)
            if checkpoint:
                checkpoint()


def output_path_for(src, codec="h265", size=None):
    src = Path(src)
    keep = (".mp4", ".m4v") if codec == "av1" else (".mp4", ".mov", ".m4v")
    ext = src.suffix if src.suffix.lower() in keep else (
        ".mp4" if src.suffix.lower() in (".lrv", ".mov") else ".mkv")
    return src.with_name(f"{src.stem}{config.output_suffix(codec, size)}{ext}")


def _part_files(src):
    """Every name a half-written conversion of this file could have."""
    for codec in config.CODEC_SUFFIX:
        ext = output_path_for(src, codec).suffix
        for size in (None, *config.SIZE_SUFFIX):
            yield Path(str(output_path_for(src, codec, size)) + ".part")
        for old in config.OLD_SUFFIXES:
            yield Path(src).with_name(f"{Path(src).stem}{old}{ext}.part")


def _delivery_parts(rec):
    """The .part file a delivery of this file could have left: under the name it is delivering to,
    and under the free name it settled on when that name was already taken."""
    if not rec.output:
        return
    dest = Path(rec.output)
    yield Path(str(dest) + ".part")
    stem, suffix = dest.stem, dest.suffix
    n = 2
    while n <= 20:
        yield Path(str(dest.with_name(f"{stem}_{n}{suffix}")) + ".part")
        n += 1


@dataclass
class FileStat:
    exists: bool
    size: int = 0
    mtime_ns: int = 0

    @property
    def shape(self):
        """What Windows shows in the file's properties: its size and its date."""
        return (self.size, self.mtime_ns)


def file_stat(path):
    """A file's size and date, from one cheap stat call. Never reads the file's content."""
    try:
        st = os.stat(path)
    except (OSError, ValueError):
        return FileStat(False)
    return FileStat(True, st.st_size, st.st_mtime_ns)


def fingerprint_matches(rec):
    if not rec.source:
        return False
    st = file_stat(rec.source)
    return st.exists and st.size == rec.source_size and st.mtime_ns == rec.source_mtime_ns


def output_intact(rec):
    """True when the delivered file still has exactly the size and dates it was given, which
    is what makes a finished conversion recognisable again without reading it."""
    if not rec.output:
        return False
    st = file_stat(rec.output)
    return st.exists and st.size == rec.output_size and st.mtime_ns == rec.output_mtime_ns


def settle(rec):
    """The final status of a delivered file, from what its checks found. The one place that decides
    it, so a delivery settled now and one settled by recovery can never disagree."""
    # A delivered record carries its verdict (0 verified, 1 below target) written before the rename.
    # -1 only comes from a database made before that column existed, and such a record is already
    # below_bar, which is kept as it is.
    rec.status = "below_bar" if rec.status == "below_bar" or rec.warned == 1 else "verified"
    return rec


def output_carried(rec):
    """A finished conversion to carry forward when the batch is added again: it must still be beside
    the original with the recorded size and date, which is all that proves it is the same file."""
    return output_intact(rec)


class Verdict(Exception):
    """Conversion finished but must not replace anything. The original stays."""
    def __init__(self, reason, score=None, retry_stricter=False):
        super().__init__(reason)
        self.reason, self.score, self.retry_stricter = reason, score, retry_stricter


def forget_everything(db_path, work_dir):
    """Drops all file status and any half-finished work. Originals, conversions and reports stay."""
    clean_scraps(db_path, work_dir)
    db.clear(db_path)


def clean_scraps(db_path, work_dir):
    """Deletes every half-written file an interrupted run could leave behind, in the work folder
    and beside the originals, whether or not its record still exists. Nothing finished is ever
    matched: only .part names and work folders. Cheap, so it runs before every batch."""
    if Path(work_dir).exists():
        for d in Path(work_dir).glob("job_*"):
            shutil.rmtree(d, ignore_errors=True)
    for r in db.read_records(db_path):
        if not r.source:
            continue
        for part in _part_files(r.source):
            part.unlink(missing_ok=True)
        for part in _delivery_parts(r):
            part.unlink(missing_ok=True)
        # A delivery that clashed with an existing name writes to <name>_2.part before its record
        # names it. Only this source can make those names, so every one of them is always a scrap.
        for part in _free_parts(r.source):
            part.unlink(missing_ok=True)


def _free_parts(src):
    """Every <name>_n.part beside the original, for each codec and size this tool can make."""
    for codec in config.CODEC_SUFFIX:
        for size in (None, *config.SIZE_SUFFIX):
            base = output_path_for(src, codec, size)
            for n in range(2, 21):
                yield Path(str(base.with_name(f"{base.stem}_{n}{base.suffix}")) + ".part")


def recover(db_path, work_dir):
    """After a crash or a stop: every file that was mid-way goes back in the queue, every scrap
    goes, and a delivery cut off between writing its record and renaming its file is settled.

    Called once, before the batch starts converting, and by the app when it starts. It only
    reads the database and the folders, never a file's content."""
    for r in db.read_records(db_path, "encoding"):
        r.status, r.reason = "pending", ""
        db.save(db_path, r)
    for r in db.read_records(db_path, "delivering"):
        dest = Path(r.output) if r.output else None
        st = file_stat(dest) if dest else FileStat(False)
        if st.exists and r.output_size > 0 and st.size == r.output_size:
            # The rename happened but the record wasn't finished: record the delivered file's date
            # and settle it, so it is recognised as done instead of being converted again.
            r.output_mtime_ns = st.mtime_ns
            r.status = "delivered"
            db.save(db_path, r)
        else:
            r.status, r.reason, r.output = "pending", "", ""
            db.save(db_path, r)
    for r in db.read_records(db_path, "delivered"):
        settle(r)
        db.save(db_path, r)
    clean_scraps(db_path, work_dir)


class Converter:
    def __init__(self, db_path, work_dir, encoder="auto", ladder=None, on_event=None, only=None, codec="h265",
                 max_resolution="original", quality=config.DEFAULT_QUALITY):
        self.db_path = Path(db_path)
        self.work_dir = Path(work_dir)
        self.codec = codec
        self.max_resolution = max_resolution
        self.encoder = encode.resolve_encoder(encoder, codec)
        self.quality = quality
        self.ladder = list(ladder) if ladder else config.ladder_for(self.encoder, quality)
        self.on_event = on_event or (lambda ev: None)
        self.gate = encode.Gate()
        self._scope = {}
        self._hints = {}
        self.replaces = {}      # original -> an earlier conversion to send to the Recycle Bin once its redo is done
        self._recovered = False
        if only:
            self.add_files(only)

    def _ensure_recovered(self):
        """Recovery runs once, before any record is read, whichever order the caller uses:
        interrupted files go back in the queue, a delivery cut off mid-way is settled, scraps go."""
        if not self._recovered:
            recover(self.db_path, self.work_dir)
            self._recovered = True

    # --- queue -------------------------------------------------------------
    def add_files(self, paths, redo=None):
        """Adds files to this batch. A finished conversion is carried forward without being
        converted again: it must still be beside the original with the recorded size and dates,
        and its record must say the checks got through. Nothing here reads a file's content."""
        self._ensure_recovered()
        redo = redo or {}
        for p in paths:
            p = str(Path(p).resolve() if not isinstance(p, str) else p)
            try:
                st = os.stat(p)
            except OSError:
                continue        # gone since it was chosen; nothing to convert and nothing to forget
            rec = db.get(self.db_path, p)
            old = redo.get(p)
            self._scope[p] = True
            if old:
                self.replaces[p] = str(old)
                rec = None      # a redo always converts again, even if its source looks unchanged
            elif rec and not (rec.source_size == st.st_size and rec.source_mtime_ns == st.st_mtime_ns):
                rec = None      # its source changed since the record: start over
            if rec and rec.status in ("kept_original", "failed", "pending"):
                continue        # still to do, or already refused: nothing to reset
            if rec and rec.status in db.DONE and output_carried(rec):
                continue        # done: its output is still there with the size and date it was given
            # Either new, changed since its record, or its conversion can no longer be found:
            # it starts again as a fresh pending record.
            db.save(self.db_path, db.Record(source=p, source_size=st.st_size, source_mtime_ns=st.st_mtime_ns))
            for part in _part_files(p):     # any delivery name it once aimed for is scrap now
                part.unlink(missing_ok=True)

    def record(self, source):
        return db.get(self.db_path, str(source))

    def records(self):
        return db.read_records(self.db_path)

    # --- controls ----------------------------------------------------------
    def pause(self):
        self.gate.pause()
        self.on_event({"type": "paused"})

    def resume(self):
        self.gate.resume()
        self.on_event({"type": "resumed"})

    def stop(self):
        self.gate.request_stop()

    @property
    def is_paused(self):
        return self.gate.paused

    # --- batch -------------------------------------------------------------
    def run(self):
        self._ensure_recovered()
        todo = [p for p in self._scope if self.record(p).status == "pending"]
        total_bytes = sum(self.record(p).source_size for p in todo) or 1
        done_bytes = 0
        started = time.time()
        if not os.environ.get("PYTEST_CURRENT_TEST"):
            tools.keep_awake(True)
        self.on_event({"type": "batch_start", "count": len(todo)})
        finished, report = [], None
        try:
            for i, path in enumerate(todo):
                rec = self.record(path)
                size = rec.source_size

                def progress(frac, stage, path=path, done=done_bytes, size=size, i=i):
                    overall = (done + size * frac) / total_bytes
                    took = time.time() - started
                    eta = took * (1 - overall) / overall if overall > 0.002 else None
                    self.on_event({"type": "progress", "path": path, "file_fraction": frac, "stage": stage,
                                   "overall": overall, "eta_seconds": eta, "index": i, "count": len(todo)})

                self.on_event({"type": "file_start", "path": path, "index": i, "count": len(todo)})
                try:
                    self._convert(rec, progress)
                except encode.Stopped:
                    # The current file goes back in the queue and its scraps go, right now, so a
                    # stop never leaves a .part beside the original. Finished files keep their place.
                    rec = self.record(path) or rec
                    rec.status, rec.reason = "pending", ""
                    db.save(self.db_path, rec)
                    clean_scraps(self.db_path, self.work_dir)
                    self.on_event({"type": "stopped"})
                    return self._cleanup_and_summary()
                finished.append(path)
                try:
                    report = reports.write_batch_report(reports.reports_dir(self.db_path),
                                                        [self.record(p) for p in finished], report,
                                                        batch={"started": started, "encoder": self.encoder})
                except OSError:
                    pass    # a report that can't be written must never stop the conversions
                # What is settled as done is already in the report, and what is still in the note
                # counts as waiting: the title is never "Done" while a file is left for next time.
                statuses = {s: sum(1 for p in self._scope if (self.record(p) or rec).status == s)
                            for s in ("verified", "below_bar", "kept_original", "failed", "pending")}
                statuses["encoding"] = sum(1 for p in self._scope if (self.record(p) or rec).status in db.IN_FLIGHT)
                self.on_event({"type": "summary", "summary": statuses})
                if self.gate.stop:
                    # A stop asked for just as this file finished: report it as stopped, not done.
                    self.on_event({"type": "stopped"})
                    return self._cleanup_and_summary()
                self.on_event({"type": "file_done", "path": path, "record": self.record(path)})
                done_bytes += size
        finally:
            tools.keep_awake(False)
        # Never leave a half-written file behind, even if the run threw.
        clean_scraps(self.db_path, self.work_dir)
        summary = self._cleanup_and_summary()
        self.on_event({"type": "batch_done", "summary": summary})
        return summary

    def _cleanup_and_summary(self):
        if self.work_dir.exists():
            for d in self.work_dir.glob("job_*"):
                shutil.rmtree(d, ignore_errors=True)
        recs = [r for r in (self.record(p) for p in self._scope) if r is not None]
        counts = {s: sum(1 for r in recs if r.status == s)
                  for s in ("verified", "below_bar", "kept_original", "failed", "pending", "encoding")}
        counts["done"] = counts["verified"] + counts["below_bar"]
        return counts

    # --- one file ----------------------------------------------------------
    def _convert(self, rec, progress):
        src = rec.source
        work = self.work_dir / f"job_{hashlib.sha1(src.encode()).hexdigest()[:12]}"
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True)
        rec.status = "encoding"
        rec.reason = ""
        rec.encoder = self.encoder
        rec.started, rec.finished = time.time(), 0.0
        db.save(self.db_path, rec)
        try:
            self._convert_inner(rec, work, progress)
        except encode.Stopped:
            rec.started = 0.0
            raise
        except Verdict as v:
            self._finish_kept(rec, v)
        except Exception as ex:
            rec.status = "failed"
            rec.reason = f"Could not convert, original kept: {ex}"
            db.save(self.db_path, rec)
        finally:
            shutil.rmtree(work, ignore_errors=True)
            for part in _part_files(src):
                part.unlink(missing_ok=True)
        rec.finished = time.time()
        db.save(self.db_path, rec)

    def _finish_kept(self, rec, v):
        rec.status = "kept_original"
        rec.reason = v.reason
        if v.score:
            rec.vmaf_mean, rec.vmaf_p1 = v.score.mean, v.score.p1
        db.save(self.db_path, rec)

    def _convert_inner(self, rec, work, progress):
        gate = self.gate
        src = rec.source
        info = scan.probe_file(src)
        if info.codec not in config.CONVERTIBLE_CODECS:
            raise Verdict(f"This is {info.codec}, which this tool doesn't convert, so it was left alone.")
        progress(0.0, "search")
        tmp_src_stat = (info.size, info.mtime_ns)
        target = config.target_size(info.width, info.height, self.max_resolution)
        segments = encode.cut_segments(src, info, work, gate=gate)
        steps = max(2, len(self.ladder) // 2)
        done_steps = [0]

        def on_step(_):
            done_steps[0] += 1
            progress(WEIGHTS["search"] * min(1.0, done_steps[0] / steps), "search")

        found = encode.search_quality(segments, self.encoder, self.ladder, info, work,
                                      guess=self._hints.get(info.group), gate=gate, on_step=on_step, target=target,
                                      bar=self.quality.search_bar())
        self._hints[info.group] = found.index
        for at, seg in segments:
            if Path(seg).parent == work:
                Path(seg).unlink(missing_ok=True)

        best = None     # the best conversion so far that is below the bar
        for idx in range(found.index, len(self.ladder)):
            q = self.ladder[idx]
            rec.quality, rec.encode_runs = q, rec.encode_runs + 1
            db.save(self.db_path, rec)
            video = work / "video.mp4"
            base = WEIGHTS["search"]

            def on_enc(t, base=base):
                progress(base + WEIGHTS["encode"] * min(1.0, t / (info.duration or 1)), "encode")

            code, err = encode.encode_video(src, video, self.encoder, q, info, gate, on_enc, target)
            if code or not video.exists():
                raise RuntimeError(f"the encoder stopped: {err.strip()[-300:]}")
            built = work / f"built{output_path_for(src, self.codec).suffix}"
            self._build(src, video, built, gate, bool(target), info)
            progress(base + WEIGHTS["encode"], "verify")
            base2 = base + WEIGHTS["encode"]

            def on_ver(t, base2=base2):
                progress(base2 + WEIGHTS["verify"] * min(1.0, t / (info.duration or 1)), "verify")

            try:
                score = self._verify(src, built, info, work, gate, on_ver, target)
            except Verdict as v:
                if v.retry_stricter:
                    kept = work / f"best{built.suffix}"
                    os.replace(built, kept)
                    video.unlink(missing_ok=True)
                    best = (kept, v.score)
                    continue
                if best:        # a stricter try grew or didn't match: settle for the best one
                    break
                raise
            self._finish(rec, built, info, score, tmp_src_stat, gate)
            progress(1.0, "done")
            return
        if best:
            self._finish(rec, best[0], info, best[1], tmp_src_stat, gate)
            progress(1.0, "done")

    @staticmethod
    def _grafts(src, info):
        """MP4-family H.264 files get their new video track slotted in, keeping everything else
        byte for byte. Older formats are rewritten by FFmpeg, which copies sound and dates."""
        return Path(src).suffix.lower() in config.GRAFT_EXTS and not (info and info.legacy)

    def _build(self, src, video, built, gate, resized=False, info=None):
        if self._grafts(src, info):
            mp4graft.graft(src, video, built, gate.checkpoint, resized=resized)
            return
        # The picture must start as long after the sound as in the original. The encode keeps that
        # gap for most files, but loses it when leading frames were skipped, so it is set back here.
        shift = []
        if info is not None:
            gap = info.video_start - scan.stream_start(video)
            if abs(gap) > 0.001:
                shift = ["-itsoffset", f"{gap:.6f}"]
        code, err = encode.run_ffmpeg(["-y", *shift, "-i", video, "-i", src, "-map", "0:v", "-map", "1:a?", "-map", "1:s?",
                                       "-map_metadata", "1", "-c", "copy", built], gate)
        if code:
            raise RuntimeError(f"could not write the file: {err.strip()[-300:]}")

    def _verify(self, src, built, info, work, gate, on_time, target=None):
        """Every check must pass before the file is delivered. Raises Verdict."""
        out = scan.probe_file(built)
        if out.size >= info.size:
            raise Verdict(f"Conversion is not smaller ({out.size:,} vs {info.size:,} bytes), original kept.")
        problems = []
        wanted = "av1" if self.codec == "av1" else "hevc"
        if out.codec != wanted:
            problems.append(f"video is {out.codec}")
        if (out.width, out.height) != (target or (info.width, info.height)):
            problems.append("resolution differs")
        want_pix = "yuv420p" if info.legacy else info.pix_fmt.replace("yuvj", "yuv")
        if out.pix_fmt.replace("yuvj", "yuv") != want_pix:
            problems.append(f"pixel format differs ({out.pix_fmt} vs {want_pix})")
        if out.color_range != encode.out_range(info) and info.color_range not in ("", "unknown"):
            problems.append("colour range differs")
        if out.audio_codecs != info.audio_codecs:
            problems.append("audio tracks differ")
        # Every frame must keep its time. The span from the first frame to the last is compared,
        # not the container's duration, which an encoder's start delay (edit list) can skew.
        # Deinterlaced files have one frame per field: twice the frames, the last one half a frame later.
        per = encode.frames_per_frame(info)
        frame = 1 / (info.fps or 30) / per
        (nf_a, span_a), (nf_b, span_b) = self._timeline(src, info.fps), self._timeline(built)
        span_a += frame * (per - 1)
        nf_a *= per
        if abs(span_b - span_a) > frame / 2:
            problems.append(f"duration differs ({span_b:.3f}s vs {span_a:.3f}s)")
        if nf_a != nf_b:
            problems.append(f"frame count differs ({nf_b} vs {nf_a})")
        if self._grafts(src, info):
            if mp4graft.nonvideo_digests(src) != mp4graft.nonvideo_digests(built):
                problems.append("audio or telemetry tracks changed")
            if mp4graft.udta(src) != mp4graft.udta(built):
                problems.append("camera info changed")
        if problems:
            raise Verdict("Conversion did not match the original, original kept: " + "; ".join(problems))
        score = encode.measure_vmaf(built, src, info, work, gate, on_time, target)
        if score.frames != nf_a:
            raise Verdict(f"VMAF compared {score.frames} frames out of {nf_a}, original kept.")
        if not score.passes(bar=self.quality.search_bar()):
            raise Verdict("VMAF short of what the search aims for.", score, retry_stricter=True)
        return score

    @staticmethod
    def _timeline(path, fps=None):
        """(frames, seconds from the first frame's time to the last's). See encode.timeline."""
        tl = encode.timeline(path, fps)
        return tl.frames, tl.span

    def _finish(self, rec, built, info, score, src_stat, gate):
        """The search is over: apply the warning values and the minimum to the result."""
        q = self.quality
        if not q.keeps(score.mean, score.p1):
            raise Verdict(f"VMAF below your minimum: average {score.mean:.1f} (minimum {q.min_mean:g}), worst 1% "
                          f"{score.p1:.1f} (minimum {q.min_p1:g}). Nothing was kept, and your original is untouched.", score)
        if q.meets_warning(score.mean, score.p1):
            self._deliver(rec, built, info, score, src_stat, gate)
        else:
            self._deliver(rec, built, info, score, src_stat, gate, "below_bar",
                          f"VMAF below the target: average {score.mean:.1f} (target {q.warn_mean:g}), worst 1% "
                          f"{score.p1:.1f} (target {q.warn_p1:g}). Compare it before removing the original.")

    def _deliver(self, rec, built, info, score, src_stat, gate, status="verified", reason=""):
        """Moves the verified file beside the original. Originals are not touched."""
        st = os.stat(rec.source)
        if (st.st_size, st.st_mtime_ns) != src_stat:
            raise RuntimeError("the original changed while it was being converted")
        size = self.max_resolution if config.target_size(info.width, info.height, self.max_resolution) else None
        dest = output_path_for(rec.source, self.codec, size)
        old = self.replaces.get(rec.source)     # an earlier conversion this one is made to replace
        n = 2
        while dest.exists() and not (old and _same_path(dest, old)):
            # A half-written .part from a delivery this batch interrupted is headed for a taken name
            # too: it is not settled as done, so it is skipped so the file lands where it was going.
            dest = dest.with_name(f"{Path(rec.source).stem}{config.output_suffix(self.codec, size)}_{n}{dest.suffix}")
            n += 1
        part = Path(str(dest) + ".part")
        text = label.make(label.Label(
            version=config.VERSION, codec=self.codec, encoder=self.encoder, quality=g(rec.quality),
            target_mean=self.quality.warn_mean, target_p1=self.quality.warn_p1, vmaf_mean=score.mean,
            vmaf_p1=score.p1, original_bytes=st.st_size, saved_bytes=st.st_size - os.path.getsize(built),
            date=time.strftime("%Y-%m-%d"), original=Path(rec.source).name))
        if not label.write(built, part, text, gate.checkpoint):
            with open(built, "rb") as a, open(part, "wb") as b:     # delivered without a label
                while True:
                    data = a.read(4 << 20)
                    if not data:
                        break
                    b.write(data)
                    gate.checkpoint()
        digest = sha256_file(part, gate.checkpoint)
        if old and os.path.exists(old):
            # A redo: the earlier conversion goes to the Recycle Bin, where it can still be restored.
            from . import trash     # trash imports this module
            if not trash._send_to_recycle_bin(old) and _same_path(dest, old):
                dest = _free_name(dest, rec.source)
        # Delivery, in an order a crash at any point can be recovered from. The file is given its
        # exact name, size and dates but stays a .part until the record names it: writing the record
        # first (status "delivering") means a crash during the rename is found and settled next time,
        # instead of leaving an unrecorded file that looks finished.
        tools.set_file_times(part, int(st.st_ctime * 1e9), st.st_mtime_ns)
        final = os.stat(part)
        made = scan.probe_file(part)    # the .part carries the final name's content, so it reads the same
        rec.codec = self.codec
        rec.target_mean, rec.target_p1 = self.quality.warn_mean, self.quality.warn_p1
        rec.source_width, rec.source_height = info.width, info.height
        rec.duration = made.duration
        rec.status = "delivering"
        rec.reason = reason
        rec.output = str(dest)
        rec.output_size = final.st_size
        rec.output_mtime_ns = final.st_mtime_ns
        rec.output_sha256 = digest
        rec.vmaf_mean, rec.vmaf_p1 = score.mean, score.p1
        rec.output_width, rec.output_height = made.width, made.height
        rec.warned = 1 if status == "below_bar" else 0
        db.save(self.db_path, rec)       # a stop before the rename leaves only the .part, which recovery deletes
        gate.checkpoint()
        os.replace(part, dest)
        rec.status = "delivered"
        db.save(self.db_path, rec)
        settle(rec)
        db.save(self.db_path, rec)
