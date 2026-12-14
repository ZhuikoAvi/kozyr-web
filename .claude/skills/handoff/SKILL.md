---
name: handoff
description: Compress the current chat into a handoff doc to continue in a fresh chat (saves tokens on long chats). Run: /handoff <what the next chat is for>.
argument-hint: "What is the next session for?"
disable-model-invocation: true
---

Source: mattpocock/skills (MIT), adapted.

Write a handoff doc so a fresh chat can continue. Save to `docs/handoff/YYYY-MM-DD-<topic>.md` in the repo and show the user the path and full text (he pastes it into the new chat). Write the doc in English (cheaper in tokens); tell the user in Russian what you did.

Start with date/time and a warning: everything was true at that moment; verify current state (branches, files, versions) before acting.

Sections: 1) goal and what is done; 2) what remains, numbered; 3) decisions and constraints that must not be broken; 4) files touched; 5) skills to call (e.g. /grill-me). Add: "Reply to the user in Russian, plain words."

Do not duplicate commits/README/CLAUDE.md — reference paths. Remove keys, passwords, tokens, personal data.
