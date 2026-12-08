"""Headless batch, used by the check to test a real crash, stop and resume."""
import argparse, sys, threading
from .engine import Converter
from .scan import scan_folder


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("convert")
    c.add_argument("folder")
    c.add_argument("--db", required=True)
    c.add_argument("--work", required=True)
    c.add_argument("--encoder", default="auto")
    c.add_argument("--stop-after", type=float, default=None,
                   help="stop the batch this many seconds after the first file starts, as pressing Stop does")
    c.add_argument("--stop-after-files", type=int, default=None,
                   help="stop the batch once this many files have finished, which is a stop between files")
    a = ap.parse_args(argv)
    files = scan_folder(a.folder).h264
    conv = Converter(a.db, a.work, encoder=a.encoder)
    conv.add_files([f.path for f in files])
    fired = []

    def on_event(ev):
        # The interval starts once the first file is under way, so a short stop lands mid-file,
        # where stopping is hardest to recover from: inside the checks or the delivery.
        if ev.get("type") == "file_start" and not fired and a.stop_after:
            fired.append(True)
            t = threading.Timer(a.stop_after, conv.stop)
            t.daemon = True
            t.start()
        elif ev.get("type") == "summary" and a.stop_after_files:
            done = ev["summary"]["verified"] + ev["summary"]["below_bar"]
            if done >= a.stop_after_files:
                conv.stop()

    conv.on_event = on_event
    print(conv.run())
    return 0


if __name__ == "__main__":
    sys.exit(main())
