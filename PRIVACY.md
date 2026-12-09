# Enloop privacy policy

Effective 2026-08-22. This file is the policy; its history is public in this
repository, so every change to it is visible. The same text is served at
<https://enloop-md.github.io/enloop/privacy.html> for the Chrome Web Store
listing — keep the two in step.

## The short version

Enloop has no server and no accounts. It collects nothing, and stores
everything on your machine, in places you choose. It transmits nothing —
with one exception that you switch on yourself: if you connect a **Notion
page** as a storage, the cases, run reports and screenshots of that storage
are sent to your Notion workspace.

## What the extension stores, and where

- **Test cases, runs, reports and feedback files** are plain files in a
  local folder you connect through your browser's File System Access
  picker. They never leave that folder unless you move them.
- **Questions you send to a local agent session** — and, if you leave the
  boxes ticked when asking, a screenshot of the visible tab and a
  scripts-and-styles-stripped copy of the page's HTML — are files in that
  same connected folder (its `agent/` directory). They exist so an agent
  running on your own machine can read them; the extension sends them
  nowhere, and the folder's `.gitignore` keeps them out of version control.
- **A Notion page you connect** (optional) holds the cases of that storage
  as subpages, each run's report as a subpage of its case, the screenshots of
  finished runs, and a table of versions. Enloop signs in to Notion as you,
  through Notion's own sign-in window, and can reach what your Notion account
  can reach. A working copy of those cases, and the full run details
  (step state, console capture, screenshot files), stay in this browser's
  private storage. The Notion sign-in token is kept in the browser's
  extension storage and nowhere else; removing the storage in Settings
  deletes the token and the working copy, and leaves Notion as it is.
- **Panel state** — which screen was open, your capture preferences — lives
  in the browser's extension storage on your machine.
- **Site access** is granted by you, per origin, at the moment a step first
  needs it, and can be revoked at any time in Chrome's extension settings.

## What the extension can read

On sites you have granted access to, and only while you run a case there,
the extension acts on the page: it highlights elements, inserts values you
chose, and executes a case's automated steps. If you switch capture on for
a run, the page's console output and request log are recorded **into the
local run files** — those may contain data shown by the page, and they stay
on your machine under your control.

## What leaves your machine

Nothing, to us — Enloop's developers operate no backend and receive no
data, no telemetry, no analytics, no crash reports. Sharing is always your
own action: a share link carries the case *inside the URL* (the online
viewer renders it in your browser; the case text in the link's fragment is
not sent to the hosting server), a downloaded HTML page is a local file,
and anything you commit to a repository goes where you point it.

To Notion, only if you connected a Notion page, and only for that storage:
case text, run reports (including the console digest when you chose to
attach it to the report), screenshots of finished runs, and a short comment
naming each version. This goes from your browser straight to Notion
(`mcp.notion.com` and `api.notion.com`) under your own Notion account and
Notion's terms. Folder storages send nothing anywhere.

## The agent skills

The Claude Code and Codex skills run inside your own coding agent, under
your account with that provider, subject to that provider's terms. Enloop
adds no collection there either: the skills read your repository and write
case files into your local data folder.

## Changes

Changes to this policy are commits to this repository — diffable, dated,
and attributable, like everything else here.

## Contact

Questions or concerns: open an issue at
<https://github.com/enloop-md/enloop/issues> or write to
<ryabenko.sergey@gmail.com>.
