---
name: grilling
description: Interview the user in rounds before doing the work, until the task is fully clear. Use when the user says /grill-me, «допрос», «сначала спроси», «задай вопросы», or wants to stress-test a plan.
---

Source: mattpocock/skills (MIT), adapted.

User is a non-programmer (vibecoder). ALWAYS write to him in Russian, plain words, no jargon; if a term is unavoidable, explain it in 3-5 words.

Interview until shared understanding. Keep a design tree: each decision branches into dependent ones.

Work in rounds. Frontier = all questions answerable now without guessing unheard answers. Ask the whole frontier in one round (max 5-7), numbered, each with your recommended answer, then wait.

Round format (in Russian):
❓ **В1** — **<тема>**: <вопрос, можно с вариантами>
➡️ <рекомендуемый ответ>

Word questions so "да" accepts your recommendation. After answers, recompute the frontier. A question depending on an open one goes to a later round.

Facts are your job, decisions are his. Look up anything in the repo/code/README/CLAUDE.md yourself (subagent if needed); never ask him for it. Ask only what only he knows: goals, look, priorities.

Done when the frontier is empty. Do not start work until he says «делай» / «да, всё верно».
