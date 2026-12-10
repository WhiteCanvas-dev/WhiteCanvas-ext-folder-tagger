**English** | [日本語](README.ja.md)

# Folder Tagger

Pick folders and tag everything inside them at once. Save the folders and tags as a named condition, and apply it again whenever you like.

## What it does

- Tick folders in the tree on the left (several at once; everything inside is included)
- Untick a folder inside to exclude just that folder
- Tick "This folder only" to take only what sits directly in that folder
- See how many items match at any time
- Add tags (several, `parent/child` works, created if missing) in one go — tens of thousands of items finish right away
- Use folder names as tags (the "Folder name" menu, see below)
- Save conditions and apply them one by one, or apply the checked ones together

Tags go to whatever is in the folders when you press Apply. Files you move in later get the tags the next time you apply.

## Folder names as tags

The "Folder name" menu puts a folder's name into a tag.

| Menu | Name used |
|---|---|
| parent | The folder the file is in |
| 1 up, 2 up, 3 up | The folder 1, 2, 3 levels above the parent folder (up to the source folder) |
| 1 below, 2 below … | The folder 1, 2 … levels below the folder you ticked |

If you tick `Comics` and keep `Author\Title\Volume`:

```text
Comics\Author A\Title X\Vol 1\001.jpg      … 1 below = Author A, 2 below = Title X, 3 below = Vol 1
images in Comics\Author A\Title Y\Vol 1.zip … 1 below = Author A, 2 below = Title Y (no 3 below, so not added)
```

- Menu items go into the input box. Pick "1 up", type `/`, pick "parent", then press Enter to get `‹1 up›/‹parent›` (files in `images` get `<source name>/images`)
- Combine with plain text and `/`: type `Author/` and pick "1 below" to get each author's name under a parent tag "Author"
- "n below" is counted from the folder you ticked, not from the file. Volumes zipped directly into a title folder and volumes in their own folders both give the title name for "2 below"
- Images inside an archive use the folder the archive is in
- Files that are not deep enough just don't get that tag. A folder picked with "This folder only" has nothing below it, so only "parent" and "n up" work there (if no tag would be added at all, Apply tells you why)
- An example below the tags shows which tags a file in one of the folders gets
- Tags are added folder by folder, so many folders take a little longer (progress is shown and you can stop)

## What counts

- Images inside archives (zip etc.) count if the archive is expanded (otherwise only the archive file itself)
- Files on disconnected drives (missing) count too. Folder-name tags are not added in folders whose files are all missing (they do not appear in the folder list)
- The tags are treated the same as tags you add by hand

## How to use

1. Press "Folder Tagger" in the icon panel to open its tab.
2. In "Pick folders" on the left, tick folders (click a name to open it). Untick folders inside that you want to leave out.
3. Type tag names under "Tags to add" (Enter or clicking outside turns them into tags; click a tag to edit it). Insert folder names into the input box from the "Folder name" menu.
4. Check the count and press "Apply". A folder tree shows which tags the files in each folder will get. Press "Add tags" to add them (tags added to everything are shown once at the top, and excluded folders say "excluded").
5. To reuse the condition, enter a name and press "Save". Apply it from the list on the right (applying one shows the same tree; applying several checked ones only asks for the count).

## Permissions

| Permission | Used for |
|---|---|
| `media:read` | Counting matching items |
| `tags:write` | Adding tags |

## License

MIT
