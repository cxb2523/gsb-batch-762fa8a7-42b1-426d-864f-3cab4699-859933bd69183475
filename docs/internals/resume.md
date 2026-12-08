# Pause, resume and crash recovery

ClipShrink saves every state change to a small database before work moves on, so pausing, stopping and crashing are all safe for finished files.

## Pause

Pause is held in memory only. While FFmpeg is running, pausing suspends the FFmpeg process in place (Windows `NtSuspendProcess`), so no progress is lost. During the steps that run inside ClipShrink itself (hashing, the final copy, building the MP4), pause takes effect at the next checkpoint instead. Closing the app while paused does not keep the paused state.

## Stop

Closing the window while converting asks "Stop converting?". If you confirm, the current file goes back to `pending`, its temporary files are removed, and finished files are kept. A stopped run keeps the batch report as it stood after the last finished file; the stopped file is not added to it.

## Crash recovery

FFmpeg runs inside a Windows Job Object that kills it if ClipShrink dies, so no encoder is left running. The next time a conversion starts, recovery settles everything an interruption could have left, before a single file is queued:

- records marked `encoding` go back to `pending`;
- a delivery caught between writing its record and renaming its `.part` is settled: if the file arrived at its final name it is recorded as done, otherwise the file goes back to `pending` and its `.part` is deleted;
- every `.part` beside every original goes, under every name this tool can give a conversion, including the `_2`, `_3` names a delivery uses when the plain name is taken;
- every `work\job_*` folder goes.

The interrupted file restarts from the beginning; no half-finished encode is reused. Nothing finished is touched: what makes a file done is its record plus the file's size and date, so recovery never has to read a file.

In the app, recovery runs as the window opens, before the "Continue where you left off?" question is even asked, so the folder is clean and the file count right before you answer. It looks for records that are `pending`, `encoding` or `delivering` whose source still exists. If it finds any, it asks "Continue where you left off?". Nothing resumes without a Yes. If you decline, ClipShrink forgets the batch and clears its scraps.

```mermaid
flowchart TD
    A["App starts"] --> B["Recover: encoding to pending, settle deliveries, delete every .part and work folder"]
    B --> C{"Pending or encoding files whose source exists?"}
    C -- no --> Z["Normal start"]
    C -- yes --> D["Continue where you left off?"]
    D -- No --> Q["Forget everything, clear scraps"]
    Q --> Z
    D -- Yes --> E["Compare size and modified time of each source with its record"]
    E --> F{"Source changed?"}
    F -- no --> G["Keep pending record"]
    F -- yes --> I["Replace with new pending record"]
    G --> J["Convert pending files, one at a time"]
    I --> J
    J -. "crash or stop" .-> A
```

## Delivery, step by step

The moment a file could be lost is the delivery: the checked file is copied beside the original under `.part`, labelled, hashed, and only then renamed. The steps are ordered so a crash at any point can be told apart from a crash at any other:

1. The `.part` file is written, given its final name's size and the original's dates.
2. The record is saved as `delivering`, with its output name, size and dates, and whether the result met the target. A stop is honoured before the rename, leaving only the `.part`.
3. The `.part` is renamed to its final name in one step (`os.replace`, Windows' atomic `MoveFileEx`).
4. The record is saved as `delivered`, then settled as `verified` or `below_bar`.

Recovery reads the step the record stopped at and the folder together. A `delivering` record whose output is already at its final name is settled as done; one whose output is missing starts again. A `delivered` record is settled straight away. Either way, no finished file is ever converted twice and no half-written file survives.

## Stopping

Stopping a file puts it back in the queue immediately, clears its scraps, and keeps every finished file and its place in the batch report. A stop that lands after a file finished but before the next one began is reported as a stop too, so the app never says "Done" while files are still waiting.

## When files are forgotten

Remembered status goes stale the moment someone changes files outside the app, so ClipShrink keeps as little as it can. All file status is dropped when:

- you exit with no unfinished batch;
- you click **Start Over**;
- you decline "Continue where you left off?";
- the app starts and finds no unfinished batch, for example after a crash on step 4.

An unfinished batch is the one thing kept, so crash recovery works. Reports are separate and always stay. Whenever the status is dropped, every scrap is cleared in the same step, so nothing half-written outlives the record that would let recovery find it.

Whether a file is already done is decided from the folder. A scan treats an H.264 file as "Already has a conversion" if a real H.265 or AV1 file sits beside it with the same name and a tag such as `_(h265)`, `_(1080p)_(h265)`, `_(h265)_2` or the older `_H265`. A name alone isn't enough, because the file's format is checked too. From 1.9, a conversion's label (see `label.py`) also names its original, so a renamed conversion is still matched, and the scan compares the label's target, format and picture size with the settings in use to offer a redo.

Restarting is quick whatever the batch's size. A file counts as done from its record and one `stat` call on the delivered file (its size and date), never by reading it or probing it: a batch of dozens of files reopens in well under a second beyond the database read, and only the files that still need work are converted.

## The state database

The file is `%LOCALAPPDATA%\ClipShrink\state.db`, a SQLite database in WAL mode with full synchronous writes. It has one table, `files`, keyed by the source path (case-insensitive), with the status, reason, size and modified time of the source and the output, the output's SHA-256, both VMAF values, the encoder, the quality setting, the number of encodes, the format, both sizes, the duration, the values it was judged by, and when its conversion started and finished. Older databases gain these columns automatically.

| Status | Shown as |
|---|---|
| `pending` | Waiting |
| `encoding` | Working… |
| `delivering` / `delivered` | Finishing (only while a delivery is under way) |
| `verified` | Verified |
| `below_bar` | Below target (with a warning sign) |
| `kept_original` | Original kept |
| `failed` | Failed, original kept |
| `original_deleted` | Original in Recycle Bin |

A `verified` conversion at a smaller size is shown as "Resized", and one judged by other values shows them, as in "Verified at 90 / 85". That is worked out from its stored sizes, so it isn't a separate status.

"Done, has the original's name" is shown for a deleted original whose conversion was renamed; it is a display state, not a stored one.

When you add files that are already in the database, a file counts as unchanged when its size and modified time match the record. Conversions that are verified or below target are kept only while the output file still exists with the recorded size and time.

## Files that are not retried

`kept_original` and `failed` files with an unchanged source stay as they are while their batch is remembered. Once it is forgotten, a new scan offers them again. Only `pending` files are converted. If you change the original, it becomes a new pending record.

## Work and `.part` files

Encoder output is written under the work folder (`%LOCALAPPDATA%\ClipShrink\work` in the app). The one partial file beside the original is `<name>_(h265)<ext>.part` (or `_(av1)`, with a size tag if it was shrunk), written during the final copy and renamed when complete.

## Next steps

- [Continuing a batch in the app](../user-guide/converting.md)
- [How your files stay safe](safety.md)
