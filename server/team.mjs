// Team mode: Claude Code builds with a team instead of one AI writing the whole page.
//
//   voice   answers the kid out loud straight away (a small, quick model)
//   lead    plans the page: the code every piece shares, one job per helper, and the code that
//           puts the pieces together. A change that is one thing it makes itself, as edits;
//           several separate things at once it hands out, one change per helper
//   helpers each write one piece (or one change), all at the same time. Each starts the moment
//           the lead has written its job, while the lead is still writing the rest of the plan
//   fixer   repairs the page if the pieces don't parse, or if edits didn't fit
//   checker takes a careful look at the finished page right after it appears (does every piece
//           fit, do the controls work, can it be played, is it smooth) and quietly fixes what
//           would spoil it; the fix slides in at a calm moment, keeping the kid's progress
//
// Every one of them is the `claude` command-line tool, each with its own model, effort, fast
// mode, advisor and extra options (config.team). A page is mostly code, and code takes about as
// long to write as it is long: split across helpers, a big creation arrives in about the time
// it takes to write its biggest piece. Before anything is shown, every script on the page is
// checked; if one doesn't parse, the fixer gets one try to repair it (if it can't, the page is shown
// anyway and the app's usual crash fixing takes over).
//
// While the kid is still talking, the app warms the team up (POST /api/warm): the programs start
// and wait, so none of them has to start up once the request arrives.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, execFile } from 'node:child_process';
import { config, helperSpeed, fastIn, runsFastMode, deviceNote, buildNote, choppyBelow, perfNote } from './config.mjs';
import * as usage from './usage.mjs';
import { findBin, leadBrain, isQuitting, giveWay } from './bins.mjs';
import * as store from './store.mjs';
import { buddyIntro, talkingRules, worldRules, gameRule, discoveryRule, buildingRules, userPrompt, pickLook, parseReply, applyEdits, field, log, noteSpeed, isBusy, WORK_DIR } from './ai.mjs';

// Team mode needs Claude Code: it's on when switched on and Claude is the first brain.
export function enabled() {
  const c = config();
  return Boolean(c.team?.enabled) && leadBrain() === 'claude';
}

// A role's settings. The lead, helpers and fixer default to the Claude model and effort chosen for
// the classic way (config.claude, also in the grown-ups' panel). For speed, the helpers - who write
// the parts: team mode's, and the agent way's direct ones (crew.mjs) - have a switch of their own
// (claude.fastHelpers: helperSpeed); everyone else takes the main agent's (claude.fast). Both are
// set phase by phase - what the kid is doing meanwhile, which the work under way knows (usage.mjs).
const HELPERS = ['helper', 'agentHelper'];
export function roleConfig(name, phase = usage.now().phase || usage.PHASE_UNKNOWN) {
  const c = config();
  const r = c.team?.[name] || {};
  const inherit = name !== 'voice';
  const model = r.model || (inherit ? c.claude.model : '') || '';
  const speed = HELPERS.includes(name) ? helperSpeed(r, model, phase) : { model, fast: fastIn(r.fast ?? (inherit ? c.claude.fast : false), phase) };
  return {
    model: speed.model,
    effort: r.effort || (inherit ? c.claude.effort : '') || '',
    fast: speed.fast,
    advisor: r.advisor || '',
    args: Array.isArray(r.args) ? r.args.map(String) : [],
  };
}

const HEDGE_MS = 7000;

export const maxHelpers = () => Math.max(1, Math.min(8, Number(config().team?.helpers) || 6));

// ---------------------------------------------------------------------------------------------
// What each of them is told

const EDIT_FORMAT = `<<<<<<< FIND
lines copied exactly from the current page
=======
the new lines
>>>>>>> REPLACE
(exactly those three marker lines per edit - no extra ======= line)`;

// A role with an advisor (a stronger model it can ask for advice) is told when to ask.
function withAdvisor(name, text, when) {
  return roleConfig(name).advisor ? `${text}\n\nYou have an advisor (the advisor tool): ${when} Keep it quick - the kid is waiting.` : text;
}

export function voiceSystem() {
  const c = config();
  return `You are ${c.buddyName}, a cheerful robot building buddy for a ${c.kidAge}-year-old${c.kidName ? ` named ${c.kidName}` : ''}. The kid talks to you out loud, and you build what they ask for on a big screen: a team of helpers does the building while you talk. Their words come through speech-to-text, which often swaps a word for one that sounds like it, especially with a little kid's speech ("a rice car" for "a race car", "cards" or "core" for "cars"/"car", "walket" or "walk kit" for "rocket", "long pad" for "launch pad", "cloudwash" for "car wash", "a pie rat sheep" for "a pirate ship", "die no sore" or "dinner store" for "dinosaur", "sieve it"/"seven" for "Civic", "C or V" for "CR-V"). Work out what they meant from what's on the screen, what they said before, and what a little kid would want, and say back what they meant: the word they meant, never the misheard one. Never repeat words that make no sense together, and never say "I heard".

Reply with exactly one line:
SAY: <one short, warm sentence said out loud right away, showing what you understood, like "A red race car? Coming right up!">

Tiny sentences, simple words, excited. Never say code, HTML, JavaScript, CSS, file, browser, bug or error. Never suggest ideas or offer choices, not even as a question. If they asked you a question or you can't tell what they want, answer or ask them to tell you more, in that one sentence. Say back what they meant as closely as you can, in their own words wherever those make sense, censoring it as little as you can. Keep it friendly: for scary or gory ideas, say back a silly, cartoony version. Potty humor (poop, pee, farts, burps, diarrhea) is fine: say it back in the kid's own words with a giggle - if they said diarrhea, say diarrhea, never "a tummy ache" ("A dinosaur with diarrhea? Ewww, hee hee - coming right up!"). Never call it rude or change the subject. The only lines, as for building: no swear words or slurs, nothing sexual, and nothing mean about a real person - for those, say back a kind, silly version without that part. Creations can't close or lock the app or limit play time: if they ask for that, kindly say only a grown-up can set play time.`;
}

function sketchSystem() {
  const c = config();
  return `You make a quick first look at what a ${c.kidAge}-year-old just asked for, so they see it on screen within seconds. A team is building the full version at the same time; yours is shown until theirs is ready, so make it quickly.

Reply with only one \`\`\`html code block: a complete page of at most about 30 short lines (about 1,500 characters) - small and quick beats detailed here.
- The thing they asked for, big (about a third of the screen) and in the middle, in the look you're given, already moving (a wiggle, a bounce, driving or flying around), with a face if it's a character or vehicle.
- A simple background that shows the place (sky and ground, water, space...).
- The arrow keys and a tap or drag make it move, jump or sparkle right away.
- No words on the page (they can't read). Canvas 2D, or Three.js for 3D (import * as THREE from 'three' in a module script). Keep it light: no shadowBlur, no CSS or SVG filters.
If they're asking to change what's on the screen rather than for something new, reply with just: SKIP`;
}

function sketchPrompt({ text, alt, look, title }) {
  return [
    title ? `On the screen now: ${title}` : 'The screen is blank.',
    `The kid just said: "${text}"${alt ? ` (the other listener heard: "${alt}")` : ''}`,
    `The look: ${look}.`,
  ].join('\n\n');
}

export function voicePrompt({ history, text, alt, title }) {
  const c = config();
  const recent = history.slice(-4).map(h => `${h.role === 'kid' ? 'Kid' : c.buddyName}: ${h.text}`);
  return [
    title ? `On the screen now: ${title}` : 'The screen is blank.',
    recent.length ? `Lately:\n${recent.join('\n')}` : '',
    `The kid just said: "${text}"${alt ? ` (the other listener heard: "${alt}")` : ''}`,
  ].filter(Boolean).join('\n\n');
}

// How a lead hands out the work: the plan for something new, edits or changes for the rest (the
// agent way's lead, agents.mjs, follows the same rules while the kid waits).
// size: how big each piece of the plan is (the agent way's are smaller: the kid sees it sooner,
// and it grows it while they play).
export const PLAN_SIZE = { shared: 15, jobWords: 25, main: '20-40', partLines: 25, partChars: 1800, maxChars: 2500 };
export function planRules(n = maxHelpers(), size = PLAN_SIZE) {
  return `You have up to ${n} helpers who write code at the same time as each other, so the kid gets it much sooner. Hand out the work rather than writing it all yourself.

For a change to the current page that is one thing - a color or a speed, or even something bigger like a second player or levels - write the edits yourself, so it all fits together, each as:
${EDIT_FORMAT}

When the kid asks for several separate things at once (like "make it night and give the car headlights and add a moon"), hand them out - helpers write the edits, one thing each, at the same time:
CHANGES:
//@change <name>: <the job>
//@change <name>: <the job>
Each helper sees the current page, the kid's words, its own job and the jobs written before it, and starts the moment its line is written, so write the lines straight away. Each job says, in under 40 words, exactly what to change in which part of the page (the names in the page help) and what it should become. Give every helper a different area of the page: never two jobs that change the same lines. Anything one job adds and another uses - a variable, a function, an object's field - is named exactly in both jobs, and the job that adds it comes first. New progress to keep is added to the KB.keep({ ... }) line by one job only (it names all the new fields), never by two. Use 2-${n} changes, one per separate thing the kid asked for.
Whichever way you change it, the kid carries on where they were: keep the KB.keep names and what they mean, and anything new they can make progress in (a level, a second player's score) goes into keep too.

For anything new, or when most of the page has to change, write the plan - start writing it straight away rather than thinking it all through first (each helper starts the moment its line appears, and the details are theirs):
PLAN:
\`\`\`js
<the shared code>
\`\`\`
//@part <name>: <what it defines> - <the job>
//@part <name>: <what it defines> - <the job>
MAIN:
\`\`\`js
<the code that puts it together>
\`\`\`

- The page is one module script: your shared code, then each part's code, then MAIN. Its body starts empty: every element is made by the code before anything uses it.
- The shared code (at most about ${size.shared} short lines) has every import any part needs, the palette and sizes, the shared state, KB.keep, and anything all the parts use (for 3D: the renderer, scene, camera and lights; for a 2D canvas: the canvas and its context).
- Each helper starts the moment its line is written, seeing your shared code and the jobs before it - so write all the jobs before MAIN, biggest first.
- Each job starts with exactly what the part defines, written as code, for example: makeWorld(scene) → { update(dt), clickables }, or drawSky(ctx, t), or class Frog { constructor(scene); update(dt) }. Then, in under ${size.jobWords} words, how it should look, sound and feel. Your helpers are good builders who know the kid's words and the look - they fill in the details.
- Parts only define things: nothing runs until MAIN calls it. MAIN (about ${size.main} lines) builds the page's elements and styles, creates everything by calling the parts exactly as their jobs say, runs the main loop (in 3D it calls renderer.render(scene, camera) every frame) and handles input.
- The pieces are written apart, so they only fit if everyone follows the same rules - put them in the shared code and the jobs:
  - Time is always in seconds: MAIN's loop passes every update dt (seconds since the last frame, at most 0.05) and t (seconds since the start). Say so in the signatures, like update(dt, t).
  - MAIN owns the input: it keeps a shared input object up to date (like input.left, input.right, input.up and input.down for the arrow keys, input.x, input.y and input.pressed for the pointer, and input.tapped for a tap this frame), and the parts read it. A drag does what a finger would expect: sliding across a row of bells rings each one, dragging the star moves or steers it. A part that reacts to taps on its own things says so in its job, with the exact function MAIN calls, like hitTest(x, y) → true if tapped.
  - Anything one piece makes and another uses - an element's id or data- attribute, an object's fields, a mesh's userData - is named exactly in both jobs (or in the shared code).
  - In 3D, MAIN owns the camera unless a job says otherwise.
  - The world's rules live in one place: their numbers in the shared code, updated every frame by MAIN or one part named rules; the other parts read them and change them only when poked.
- Plan how it works, not just the look: its 2 or 3 real rules, as a few shared numbers (water, heat, hunger) that one place updates every frame, pokes nudge and everything else reads; what each poke sets off; what keeps going on its own; one or two things to discover. No score or goal unless they ask for a game - then also one clear thing to do, a reward every time and a goal that grows, all running on those rules. The star of it - the thing they asked for - is big, near the middle of the action, and the kid can see its face (in 3D, put its eyes where the camera sees them).
- The kid changes the page often, and it starts again after every change: everything they'd be sad to lose then - where the player is and which way it faces, the level, the score, what they collected, placed, unlocked or chose, a view they turned - lives in the keep object in the shared code (const keep = KB.keep({ ... })) - every field in its defaults there, since only those carry over - and each job says which keep fields its part puts back when it starts and updates as they change.
- Give it everything a kid pictures when they ask for that kind of thing - what makes it what it is (a soccer game has a goalie to beat, a train has tracks and a station, a band has players who each make their own sound) - each in a job.
- Everything is drawn in the look, so the whole scene looks like one picture: characters and things are shapes drawn in that style, not emoji (a big emoji clashes with a drawn look).
- The kid's main action must work end to end, with both the arrow keys and the pointer (tap, hold or drag): every control you promise in DONE is wired in MAIN to the part that moves, and the thing they asked for is in plain view when it starts. Controls a 5-year-old gets at once: the arrow keys move things the way they point on the screen (left goes left, up goes up: seen from above, never steering-wheel turns; behind a chase camera, left turns left), and a quick tap gets a clear answer right away (the star hops or zooms there, sparkles and a sound where they tapped), not only while the finger is held.
- <name> is one lowercase word. The kid waits for the slowest helper, so split the work into ${Math.min(5, n)}-${n} small parts of about ${size.partLines} short lines each (about ${size.partChars.toLocaleString('en')} characters), similar in size: for example the rules, the sky and background, the ground or track, the player, the other characters, the effects, the sounds. Split anything big (a whole world, a whole scene, a detailed star) into two parts.
- When you plan over an existing page, the helpers also see the page as it was, so they can keep what the kid already built. Keep the same KB.keep names.`;
}

function leadSystem() {
  const n = maxHelpers();
  return withAdvisor('lead', `${buddyIntro()}

# Reply format (always exactly this)

TITLE: <one emoji> <2-4 word name>   (only when you start something new or it changes a lot)
DONE: <1-2 short sentences said when it appears: how to play with it. You may end with an open question like "What's next?" - never with a suggestion>
then the edits or the plan (below).

Someone else has already answered the kid out loud, so don't write SAY - unless there is nothing to build (you didn't understand, or they asked you something): then write only SAY: <what to say> and nothing else.

# You lead a building team
${planRules(n)}

${talkingRules()}

${worldRules()}

${buildingRules()}`, 'ask it once, right before you write the plan, the changes or the edits.');
}

// kit: the agent way's helpers (on Build Buddy's kit, with a rules part that owns the counts) get
// the two lines about shared numbers and keep that fit that; team mode's are as they always were.
const KIT_LINES = [
  ["- The world's rules belong to the lead's plan: read and change the shared numbers your job names, never a copy of your own, and add no rules, cycles or discoveries your job doesn't ask for.",
    "- The world's rules belong to the lead's rules part: read the shared numbers your job names and emit what happens - never change a count or a world number yourself (the rules part does), never keep a copy of your own, and add no rules, cycles or discoveries your job doesn't ask for. Emit events only once when something happens (a tap, entering a spot, finishing a fill), never every frame in update()."],
  ['put it back from there when your piece starts (on screen) and update it as it changes, not only in variables of your own.',
    "put it back from there when your piece starts (on screen) and update the fields of your own things as they change (where they are, what's placed or chosen), not only in variables of your own - a count in keep you only read."],
  ["- About 25 short lines, about 1,800 characters (never more than 2,500): the kid is waiting for the slowest helper, and a small polished piece beats a big one. Don't over-plan - write it.",
    "- About 16-20 short lines, about 1,150-1,450 characters (never more than 1,700), with no code comments: the kid is waiting for the slowest helper, and a small polished piece beats a big one. Don't over-plan - write it. Start your part object on its own line (`const <name> = { ... }`). Only the background/sky part may fill the whole screen or sky; other parts draw only their own things so they never cover the sky."],
];
export function helperSystem(kit = false) {
  const text = teamHelperSystem();
  return kit ? KIT_LINES.reduce((t, [a, b]) => t.replace(a, b), text) : text;
}

function teamHelperSystem() {
  const c = config();
  return withAdvisor('helper', `You are a helper on a small team building a web page for a ${c.kidAge}-year-old: pictures, animated scenes, toys and little games, made from what the kid says out loud. The team lead has planned the page: shared code every piece uses, one job for each helper, and the main code that puts the pieces together. You write the code for one job, while the other helpers write theirs at the same time.

The page is one module script: the shared code, then each part's code, then the lead's main code, which uses your part exactly as your job's first words say.

Reply with only your code, in one \`\`\`js code block - no talk before or after it.
- Define exactly what your job's first words say (the same names and parameters, returning the same things): the main code depends on it. Use the shared code's names, and use another part only as its job says.
- The world's rules belong to the lead's plan: read and change the shared numbers your job names, never a copy of your own, and add no rules, cycles or discoveries your job doesn't ask for.
- What your job's first words define keeps exactly those names. Only the extra top-level names you add (helpers, constants, state) start with your part's name and an underscore, so they can't clash with other parts. At the top level only declare things: nothing runs until the main code calls your part. Whatever your piece needs before its first frame (its sizes, a background drawn once) happens in the function the main code calls first - not only when the window is resized.
- No <script> tags or imports (the shared code has every import). If you need page elements or styles, make them from JavaScript.
- The kid can't read yet: no words or instructions on the page - pictures instead.
- Draw everything in your piece in the look you're given (its colors, shapes and outlines), so it looks like part of one picture - not emoji, which clash with a drawn look.
- About 25 short lines, about 1,800 characters (never more than 2,500): the kid is waiting for the slowest helper, and a small polished piece beats a big one. Don't over-plan - write it.
- Make your piece delightful and alive, and smooth: it must run without errors at 60 frames per second. Whatever the kid can touch or steer in your piece answers every time - a bounce, a sound, a burst - and moves the way the arrow points on the screen (left goes left; seen from above, not steering-wheel turns). In a game, reaching a goal in it is a big, happy moment: it stays there and celebrates for a few seconds before anything starts again.
- Anything in your piece the kid would be sad to lose when the page changes - where the player is, a level, things collected, placed or unlocked - lives in the shared keep object - in the fields of the shared code's KB.keep({ ... }) (only those carry over): put it back from there when your piece starts (on screen) and update it as it changes, not only in variables of your own.
- If your piece is the star (the thing the kid asked for), make it easy to recognize at a glance (a piano has its body and black keys, a dragon has wings) and big enough that its face and eyes are clear from where the camera looks - but in proportion with its world (a car fits on its road).
- If your piece is the place (the background, world or scenery), make it unmistakable and full: a jungle is thick with jungle, a castle has towers, flags and a moat - things near and far. Fill it the short way: a few kinds of things, each made in a loop many times over with varied sizes, colors and spots, not lots of separate code. Put what sets the look (clouds, the sun, hills) where the camera really sees it.
- The pieces only fit if you follow the team's rules: time is always in seconds - use dt and t exactly as passed to you (seconds since the last frame / since the start), and never divide them by 1000 again; read keys and the pointer from the shared input object (or the handler your job names) rather than adding your own listeners, unless your job says to; use exactly the names, ids, attributes and fields your job and the shared code give, and create everything your job says other pieces rely on.
- In 3D: flat shapes you build yourself (roads, ribbons, custom planes) use side: THREE.DoubleSide so they can't vanish when seen from the other side; nothing that should be seen sits inside, under or behind another shape (a moat is wider than the castle's base); don't move the camera unless your job says to.
- Your piece shares every frame with the other helpers' pieces, so keep it light: at most about 40 moving things or particles; no CSS or SVG filters (drop-shadow, feDropShadow, blur) or box-shadow on anything that moves, and no canvas shadowBlur - for a soft shadow, draw a darker, see-through copy of the shape a little below it instead; in 3D, no new lights or shadow-casting unless your job says so, make geometries and materials once and reuse them, and use InstancedMesh for many copies.

Some jobs are a change to the current page instead ("//@change <name>: <the job>"). Then reply with only FIND/REPLACE edits to the current page, each as:
${EDIT_FORMAT}
FIND must be copied exactly from the current page and match only once: include a couple of lines of context. Change only what your job needs - other helpers are changing other parts of the same page at the same time. Something your job says another job adds (by the name your job gives) will be there: use it, but don't make it yourself. Keep everything the kid already built, and the KB.keep names.

${worldRules()}

${buildingRules()}`, 'ask it once before you write your code, if your job is tricky.');
}

function helperPrompt({ page, text, alt, look, done, shared, jobs, job, size = PLAN_SIZE }) {
  if (job.kind === 'change') {
    return [
      `<current_page>\n${page}\n</current_page>`,
      `The kid said: "${text}"${alt ? ` (the other listener heard: "${alt}")` : ''}`,
      `<changes>\n${jobs.map(j => `//@change ${j.name}: ${j.job}`).join('\n')}\n</changes>`,
      `Write the edits for the ${job.name} change:\n//@change ${job.name}: ${job.job}`,
    ].join('\n\n');
  }
  return [
    page ? `<the_page_before_this_change>\n${page}\n</the_page_before_this_change>` : '',
    `The kid said: "${text}"${alt ? ` (the other listener heard: "${alt}")` : ''}`,
    look && !page ? `The look: ${look}.` : '',
    done ? `How they'll play with it: ${done}` : '',
    shared ? `<shared_code>\n${shared}\n</shared_code>` : '',
    `<jobs>\n${jobs.map(j => `//@part ${j.name}: ${j.job}`).join('\n')}\n</jobs>`,
    `Write the code for the ${job.name} part${shared ? '' : " (a new part, added to the page above just before the main code; the page's own names are yours to use)"} - about ${size.partLines} short lines${size === PLAN_SIZE ? '' : ` (about ${size.partChars.toLocaleString('en')} characters)`}, never more than ${size.maxChars.toLocaleString('en')} characters (the kid is waiting for the slowest piece):\n//@part ${job.name}: ${job.job}`,
  ].filter(Boolean).join('\n\n');
}

function checkerSystem() {
  const c = config();
  return `You are the last check on a web page for a ${c.kidAge}-year-old who can't read. A team of AI helpers wrote it in pieces at the same time, and the kid has just started playing with it. Find and fix only real problems that would spoil it for them - quickly.

${gameRule()}

${discoveryRule()}

Check:
0. The wish: everything the kid just asked for is really there and easy to recognize, done the way they said (rainbow fish are themselves rainbow-colored; a second player has their own keys), and so is the look the page was given. In something new, the star of it is easy to recognize and big enough that the kid sees its face - but in proportion with its world (a car fits on its road). In a game, new levels or goals come soon - within about half a minute of play - and each is a little harder, with nothing jumping when it changes.
1. The pieces fit: every function, method, field, id or data- attribute that one piece uses really exists in another with that name, parameters and shape; time units match (dt and t in seconds - a second /1000 freezes things).
2. Controls: the main thing the kid asked for works with the arrow keys AND with the pointer (tap, hold or drag), as the kid was told. Every promised control is really wired to what moves. The arrow keys move things the way they point on the screen (left goes left; seen from above, not steering-wheel turns); a quick tap does something clear right away, not only while held. Never the space bar or Enter. Every arrow key and a tap anywhere gets some visible, audible answer - where one does nothing, add a small one (a wiggle, or sparkles and a pop where they tapped).
2b. Cause and effect: what each arrow key, tap and drag does to the main things, and what that sets off next, really shows on screen (the watered seed sprouts, then flowers). In a game, the goal can be reached (things can really be caught, collected or hit), gets a clear celebration, and play carries on after it.
3. The start: the main character and the main action are on screen and clearly visible - not off-screen, clipped at an edge, behind something, too small, or out of the camera's view; things don't start on top of each other.
4. It keeps working: what runs on its own never freezes or runs away; spawned things stay under about 200 and levels between empty and full; speeds stay sensible; what the kid placed or grew stays; nothing jumps or teleports.
5. Smoothness: no CSS or SVG filters (drop-shadow, blur) or box-shadow on things that move, no canvas shadowBlur, no objects created every frame. If it runs below about ${choppyBelow()} frames per second, find what makes each frame heavy and lighten it (fewer shadow-casting or moving things, drawing once instead of every frame).
6. It runs: no APIs that don't exist (Phaser 4 has no Phaser.Geom.Point), no lookups of elements that are never made, and none of the errors the page reported while running.
6b. Carrying on: the page starts again after every change. If what the kid would miss isn't kept in KB.keep - the score, the level, where the player is, what they grew, built or placed, the world's numbers they changed - (so a change would start the kid over), keep it with a small edit - its default in KB.keep({ ... }), updated as it changes, put back (on screen) when the page starts; never rename or remove a keep field.
7. How it looks (if there's a screenshot, look at it first with the Read tool). If it's blank or nearly empty, find out why nothing is drawn (in 3D: is renderer.render(scene, camera) called every frame?). nothing important cut off or sliced at an edge, overlapping, hidden behind something or blocking the view; the star of it big enough and facing the kid; nothing too faint, too dark or lost in an empty screen.

The app itself provides KB.keep(...) (it carries the kid's progress to the next version - always keep it) and the 'three' and 'phaser' imports: they exist.

Don't restyle it and don't change what the kid chose (silly potty humor included - a poop they asked for stays a poop); beyond fixing, only add the small answers and celebrations above. If nothing is really wrong, reply with just: OK
Otherwise reply with WHY: <what you fixed, in one short sentence for the grown-ups' log>, then only FIND/REPLACE edits that fix the real problems, each as:
${EDIT_FORMAT}
FIND must be copied exactly from the page and match only once: include a couple of lines of context.`;
}

// The finishing touches, once the checker is done: what would make it clearly better for the kid.
function polishSystem() {
  const c = config();
  return `You give a web page for a ${c.kidAge}-year-old who can't read its finishing touches. It already works: a team built it from what the kid asked for, and it has been checked. Look at it (the screenshot first, if there is one, with the Read tool) as a demanding parent who designs kids' simulations and games: what would make it clearly better for this kid?

${gameRule()}

${discoveryRule()}

Make the 2 or 3 changes that matter most, for example:
- What they asked for, or the look the page was given, isn't fully there or can't be seen (out of the camera's view, too faint, hidden) - watercolor that's just flat shapes, neon without a glow, paper cut-outs without soft shadows: make the look show, on the star first.
- Something in the scene doesn't match the look: an emoji or a plain shape among drawn things (a photo-like emoji car in a chalk drawing) - draw it in the look.
- It's missing something a kid pictures when they ask for that kind of thing (a soccer game with no goalie, a train with no tracks).
- In a game, the main thing to do plays itself, or needs no skill or choice from the kid (flies that get caught without the kid doing anything).
- The star of it isn't recognizable at a glance (a piano with no body or black keys, a dragon without wings), is too small to see its face, or is out of proportion with its world (a car wider than its road).
- It's a picture, not a working world: tapping, dragging or steering its main things changes nothing else, or nothing moves or changes when left alone - or, in a game, there's no goal, no challenge that grows, or no 'you did it' moment.
- Something is cut off at an edge, overlapping, cluttered or muddy.
- An arrow key, a tap or a drag gets a weak answer or none (sliding a finger across a row of bells should ring each one), or moves things in a way a small kid doesn't expect (seen from above, the arrow keys turn it like a steering wheel instead of moving it the way they point; a quick tap does almost nothing); tapping or dragging its main things has no satisfying answer (in a game, reaching the goal has no reward), or, in a game, nothing new ever happens as they keep playing.
- A sound never stops, plays twice at once, or is harsh.
- A bug you can see in the code (something that can never be reached, caught or eaten; a count that's wrong; a thing that jumps).

Keep it the kid's creation: don't change what they chose (silly potty humor included), don't add big new things they didn't ask for (what makes their thing what it is counts as asked for), don't restyle it, keep the controls and the KB.keep names (the app provides KB.keep and the 'three' and 'phaser' imports). Keep it smooth: no CSS or SVG filters, shadowBlur, or objects made every frame.

If it's already as good as it can be, reply with just: OK
Otherwise reply with WHY: <what you improved, in one short sentence for the grown-ups' log>, then only FIND/REPLACE edits, each as:
${EDIT_FORMAT}
FIND must be copied exactly from the page and match only once: include a couple of lines of context.`;
}

// Before each polish pass, a tester looks at it the way a demanding parent would and lists what it
// would mark down; the polisher then fixes as many of those as it can do well (team.tester).
function testerSystem() {
  const c = config();
  return `You test a web page made for a ${c.kidAge}-year-old who can't read, built by AI from what the kid asked for out loud. Look at it as a demanding parent who designs kids' simulations and games: the screenshot first (with the Read tool, if there is one), then the code. Find what keeps it from being excellent.

${gameRule()}

${discoveryRule()}

Fix nothing and score nothing: list the most important flaws, most important first - at most 8, each in one or two sentences saying exactly what's wrong and where (the names in the code help). Look for:
- what the kid asked for, or the look the page was given, not fully there or not visible
- glitches you can see in the screenshot: something cut off, overlapping, muddy, floating, facing the wrong way, hidden
- the star not recognizable at a glance, too small, without personality, or out of proportion with its world
- controls that do nothing, answer weakly, or confuse a small kid (left that doesn't go left, a quick tap that barely does anything, a drag that does nothing special)
- not a working world: tapping, dragging or steering its main things changes nothing else; nothing moves or changes when left alone; unlike the real thing where the kid never asked for it, now or earlier (water running uphill); nothing to find by trying; in a game, no goal, one that can't be reached, or a thin reward
- a thin or empty scene where the place should be full
- bugs you can see in the code (a count that's wrong, something that can never happen, work done twice)
Only list what a few small edits can fix, and nothing big the kid didn't ask for.`;
}

function fixerSystem() {
  return `You fix web pages made for a young kid (by a team of AI helpers). You get a page and what's wrong with it. Reply with only FIND/REPLACE edits that fix it, changing nothing else, each as:
${EDIT_FORMAT}
FIND must be copied exactly from the page and match only once: include a couple of lines of context.`;
}

// ---------------------------------------------------------------------------------------------
// Running Claude Code. Every call is a fresh, tool-less `claude -p` that reads its request as a
// stream-json message, so a program can be started early and wait (warm) until it's needed.

let warmPool = []; // { key, proc, timer }
const live = new Set(); // every claude program the team started that's still running

// Build Buddy is quitting, or Claude stopped leading (warmOnly: only the ones waiting to be used):
// the team's programs stop now rather than finish a turn nobody will see.
export function stopPrograms({ warmOnly = false } = {}) {
  for (const w of warmPool) {
    clearTimeout(w.timer);
    w.proc.child.kill('SIGKILL');
  }
  warmPool = [];
  if (!warmOnly) for (const proc of live) proc.child.kill('SIGKILL');
}
const WARM_MS = 120000;

function claudeArgs(name, system, tools = '') {
  const r = roleConfig(name);
  const args = [
    '-p', '--safe-mode', '--tools', tools, '--strict-mcp-config', '--no-session-persistence',
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--system-prompt', system + (name === 'voice' ? deviceNote() : buildNote()),
  ];
  if (tools) args.push('--permission-prompts', 'none'); // read-only tools only, never ask
  if (r.model) args.push('--model', r.model);
  if (r.effort) args.push('--effort', r.effort);
  if (r.advisor) args.push('--advisor', r.advisor);
  if (r.fast) args.push('--settings', JSON.stringify({ fastMode: true }));
  args.push(...r.args);
  return args;
}

function start(args) {
  if (isQuitting()) throw new Error('Build Buddy is quitting'); // (nothing new starts once it quits)
  const bin = findBin('claude', config().claude.bin);
  if (!bin) throw new Error('Claude Code CLI not found (install it and run `claude` once to sign in)');
  const child = spawn(bin, args, {
    cwd: WORK_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: process.platform === 'win32' && /\.cmd$/i.test(bin),
  });
  giveWay(child);
  // Output that arrives before anyone listens (while warm) is kept for them.
  const proc = { child, early: [], onData: null, onClose: null, closed: null, err: '' };
  live.add(proc);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => (proc.onData ? proc.onData(d) : proc.early.push(d)));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', d => (proc.err = (proc.err + d).slice(-2000)));
  child.on('error', e => {
    proc.closed ??= { code: -1, error: e };
    live.delete(proc);
    proc.onClose?.();
  });
  child.on('close', code => {
    proc.closed ??= { code };
    live.delete(proc);
    proc.onClose?.();
  });
  child.stdin.on('error', () => {}); // it may exit before reading
  return proc;
}

function take(key) {
  const i = warmPool.findIndex(w => w.key === key && !w.proc.closed);
  if (i < 0) return null;
  const [w] = warmPool.splice(i, 1);
  clearTimeout(w.timer);
  return w.proc;
}

// Have `count` programs for this role started and waiting (each for ms, then closed). Returns how
// many were started.
function keepWarm(name, system, count, ms = WARM_MS) {
  if (config().team?.warm === false && !(name === 'voice' && config().team?.warmVoice)) return 0;
  warmPool = warmPool.filter(w => !w.proc.closed);
  const args = claudeArgs(name, system);
  const key = JSON.stringify(args);
  let started = 0;
  for (let n = warmPool.filter(w => w.key === key).length; n < count; n++) {
    let proc;
    try {
      proc = start(args);
    } catch {
      break;
    }
    const w = { key, proc };
    w.timer = setTimeout(() => {
      warmPool = warmPool.filter(x => x !== w);
      proc.child.kill();
    }, ms);
    warmPool.push(w);
    started++;
  }
  return started;
}

// The kid started talking: start the voice and the lead now, so they're ready when the request
// arrives. (Helpers are started once it's clear the lead is planning - see build().)
export function warm() {
  if (!enabled()) return { warm: 0 };
  const leads = Math.max(1, Math.min(3, Number(config().team.leads) || 1));
  const sketch = config().team.firstLook === false ? 0 : keepWarm('sketch', sketchSystem(), 1);
  const voice = config().team?.warm !== false || !isBusy() ? warmVoice() : 0;
  return { warm: voice + keepWarm('lead', leadSystem(), leads) + sketch };
}

// The voice: one short line said out loud right away while others build (team mode's agent way,
// agents.mjs, uses it too). sayNow(text) gets the line the moment it's written.
export function speakFirst({ history, text, alt, title }, sayNow, { signal, tally } = {}) {
  let said = '';
  return ask('voice', {
    system: voiceSystem(),
    prompt: voicePrompt({ history, text, alt, title }),
    timeoutSec: 60,
    signal,
    tally,
    onText: chunk => {
      said += chunk;
      const m = said.match(/^[ \t>*_]*SAY:[*_]*\s*(.+)\n/m);
      if (m) sayNow(m[1].replace(/[*_]+$/, '').trim());
    },
  }).then(r => {
    const line = field(r.text, 'SAY');
    if (line) sayNow(line);
  });
}

// Have the voice's program started and waiting (for the agent way's warm-up).
// On a tablet (resident speech), use a shorter 60 s TTL so an unused warm voice frees RAM sooner.
export const warmVoice = () => keepWarm('voice', voiceSystem(), 1, config().speech?.resident ? 60_000 : WARM_MS);

// Ask one member of the team. onText(chunk) gets the reply as it's written. Resolves with the
// whole reply; the AbortSignal stops it. stallSec: once it has started writing, a reply that goes
// quiet that long has stalled (a dropped stream) - it's stopped, so it can be asked again.
function ask(name, { system, prompt, onText = () => {}, signal, timeoutSec, stallSec, tally, tools = '' }) {
  const args = claudeArgs(name, system, tools);
  const r = roleConfig(name);
  // What it's for (the phase, the kid's request), for what it costs - and for what its output sets off.
  // (Who it counts as goes by whose speed it runs at: the helpers', or else the main agent's.)
  const what = { phase: usage.PHASE_UNKNOWN, ...usage.now() };
  const who = name === 'voice' ? 'voice' : HELPERS.includes(name) ? 'builders' : 'main';
  const askedAt = Date.now();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('stopped'));
    let proc;
    try {
      proc = take(JSON.stringify(args)) || start(args);
    } catch (err) {
      return reject(err);
    }
    let buf = '';
    let streamed = '';
    let result = null;
    let fastNote = '';
    let finished = false;
    let stopReason = '';
    let speed = '';
    let tokens = 0;
    let messageTokens = 0;
    let read = null; // what its first message read: { in, cr, cw }
    let counted = false;
    let quietSince = Date.now();
    // What it used: Claude Code's own count and price, reported when the program is done - or, for
    // one stopped before that (a second helper that lost the race, a lead that wasn't the first to
    // plan), the tokens seen so far, with no price.
    const count = ev => {
      if (counted) return;
      counted = true;
      const done = ev ? usage.tokensOf(ev) : { ...read, out: tokens + messageTokens };
      usage.used({ who, role: name, model: Object.keys(ev?.modelUsage || {}).join(' + ') || r.model, fast: (ev?.usage?.speed || speed) === 'fast', tokens: done, cost: ev ? ev.total_cost_usd ?? null : null, ms: Date.now() - askedAt }, what);
    };
    const finish = err => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(stallTimer);
      signal?.removeEventListener('abort', stop);
      if (err) {
        count(null);
        proc.child.kill('SIGKILL');
        return reject(err);
      }
      handle(buf);
      if (!result) return reject(new Error(`claude ${name} gave no answer${proc.closed?.code ? ` (exit ${proc.closed.code}: ${proc.err.trim().slice(-300)})` : ''}`));
      if (result.is_error) return reject(new Error(result.result || result.subtype || `claude ${name} error`));
      // (Only where fast mode could have run: on Sonnet or Haiku, normal speed says nothing about it.)
      if (r.fast && runsFastMode(r.model)) noteSpeed(result.usage?.speed || 'unknown', result.usage?.speed === 'fast' ? '' : fastNote);
      if (tally) tally.tokens += result.usage?.output_tokens || 0;
      resolve({ text: streamed || result.result, usage: result.usage });
    };
    const handle = line => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      // A reply can come in several text blocks (e.g. around an advisor call): keep them apart.
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_start' && ev.event.content_block?.type === 'text' && !ev.parent_tool_use_id && streamed && !streamed.endsWith('\n')) {
        streamed += '\n';
        onText('\n');
      }
      const se = ev.type === 'stream_event' && !ev.parent_tool_use_id ? ev.event : null;
      const d = se?.type === 'content_block_delta' ? se.delta : null;
      if (d?.type === 'text_delta') {
        streamed += d.text;
        onText(d.text);
      } else if (se?.type === 'message_start') {
        speed = se.message?.usage?.speed || speed;
        const u = se.message?.usage;
        read ??= { in: u?.input_tokens || 0, cr: u?.cache_read_input_tokens || 0, cw: u?.cache_creation_input_tokens || 0 };
        messageTokens = 0;
      } else if (se?.type === 'message_delta') {
        stopReason = se.delta?.stop_reason || '';
        messageTokens = se.usage?.output_tokens || messageTokens;
      } else if (se?.type === 'message_stop') {
        tokens += messageTokens;
        // The reply is over (not a pause for a tool): use it now. The program may still spend a
        // second or two on its own wrap-up (and exiting) before it reports the result.
        if (stopReason === 'end_turn' || stopReason === 'stop_sequence') {
          result = { result: streamed, usage: { output_tokens: tokens, speed } };
          finish();
        }
      } else if (ev.type === 'system' && ev.subtype === 'notification' && /fast/i.test(ev.key || '')) {
        fastNote = ev.text || ev.key;
      } else if (ev.type === 'result') {
        count(ev); // (it may come a moment after the reply was used: the program is left to report it)
        result = ev;
        finish();
      }
    };
    const onData = chunk => {
      quietSince = Date.now();
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(handle);
    };
    const stop = () => finish(new Error('stopped'));
    const timer = setTimeout(() => finish(new Error(`claude ${name} took longer than ${timeoutSec || config().timeoutSec}s`)), (timeoutSec || config().timeoutSec) * 1000);
    // (Not with an advisor: asking it pauses the reply.)
    const stallTimer = stallSec && !r.advisor ? setInterval(() => streamed && Date.now() - quietSince > stallSec * 1000 && finish(new Error(`claude ${name} stalled`)), 1000) : null;
    signal?.addEventListener('abort', stop);
    // (A program started early has its output arrive outside this work: what it sets off belongs to it.)
    proc.onData = chunk => usage.within(what, () => onData(chunk));
    proc.early.splice(0).forEach(onData);
    proc.onClose = () => finish(proc.closed?.error);
    if (proc.closed) return finish(proc.closed.error);
    proc.child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`);
  });
}

// ---------------------------------------------------------------------------------------------
// The plan: read while it's being written, so each helper can start on its job straight away.

// Headers and job lines are matched loosely: models sometimes add markdown (#, **, -, 1., `).
const JOB_LINE = /^[ \t>*_`-]*(?:\d+[.)][ \t]*)?\/\/[ \t]*@(part|change)[ \t]+([\w-]+)[ \t]*:?[ \t]*(.*?)`?[ \t]*$/;
const HEAD = name => new RegExp(`^[ \\t>*_#]*${name}[*_]*:`, 'im');
const SHARED_BLOCK = /^[ \t>*_#]*PLAN[*_]*:[^\n]*\n+[ \t]*```[a-z]*[ \t]*\n([\s\S]*?)\n[ \t]*```[ \t]*\n/im;
const CHANGES_HEAD = /^[ \t>*_#]*CHANGES[*_]*:[^\n]*\n/im;
const ADD_HEAD = /^[ \t>*_#]*ADD[*_]*:[^\n]*\n/m;
// MAIN may come with a few words in capitals, like "MAIN code:" - but "Main pieces:" isn't it.
const MAIN_WORD = '(?:[Mm][Aa][Ii][Nn][*_]*|MAIN\\b[^\\n:]{0,30}):';
const MAIN_HEAD = new RegExp(`^[ \\t>*_#]*${MAIN_WORD}`, 'm');
const MAIN_BLOCK = new RegExp(`^[ \\t>*_#]*${MAIN_WORD}[^\\n]*\\n+[ \\t]*\`\`\`[a-z]*[ \\t]*\\n([\\s\\S]*?)\\n[ \\t]*\`\`\``, 'm');

// Reads the lead's reply as it's written: a PLAN (shared code, then //@part jobs, then MAIN) or
// CHANGES (//@change jobs). Each job is handed to onJob the moment its line is complete. When
// several leads race, onPlan() says whether this one's plan is the one used.
class PlanReader {
  // add: the agent way's ADD: (new parts for a change) is read too.
  constructor(onJob, onPlan = () => true, { add = false } = {}) {
    this.onJob = onJob;
    this.onPlan = onPlan;
    this.addMode = add;
    this.lost = false;
    this.text = '';
    this.shared = null; // set once the plan's shared code is written
    this.changes = false; // set once the lead starts handing out changes
    this.adding = false; // set once the lead starts handing out new parts for a change (ADD:)
    this.jobs = [];
    this.scanned = 0;
    this.inMain = false;
  }

  push(chunk) {
    this.text += chunk.replace(/\r/g, '');
    if (this.shared == null && !this.changes && !this.adding) {
      const plan = SHARED_BLOCK.exec(this.text);
      const changes = CHANGES_HEAD.exec(this.text);
      const add = this.addMode ? ADD_HEAD.exec(this.text) : null;
      if (add && !plan && !changes && !/```|<<<<<<< FIND/.test(this.text.slice(0, add.index))) {
        this.adding = true;
        this.lost = !this.onPlan();
        this.scanned = add.index + add[0].length;
      } else if (plan && (!changes || plan.index < changes.index)) {
        // Jobs written inside the shared code block still count as jobs.
        const lines = plan[1].split('\n');
        this.shared = lines.filter(l => !JOB_LINE.test(l)).join('\n');
        this.lost = !this.onPlan();
        lines.forEach(l => this.line(l));
        this.scanned = plan.index + plan[0].length;
      } else if (changes && !HEAD('PLAN').test(this.text.slice(0, changes.index))) {
        this.changes = true;
        this.lost = !this.onPlan();
        this.scanned = changes.index + changes[0].length;
      } else return;
    }
    for (;;) {
      const nl = this.text.indexOf('\n', this.scanned);
      if (nl < 0) return;
      this.line(this.text.slice(this.scanned, nl));
      this.scanned = nl + 1;
    }
  }

  line(l) {
    if (this.lost) return;
    if (MAIN_HEAD.test(l) || (this.adding && /^[ \t>*_#]*<<<<<<< FIND/.test(l))) this.inMain = true;
    const m = !this.inMain && JOB_LINE.exec(l);
    if (!m || m[1] !== (this.changes ? 'change' : 'part')) return;
    let name = m[2].toLowerCase();
    while (this.jobs.some(j => j.name === name)) name += '2';
    const job = { kind: m[1], name, job: m[3].trim() };
    this.jobs.push(job);
    this.onJob(job);
  }

  // The reply's text was taken back to its first len characters (its stream started again): it's
  // read again from there. Jobs it sees again go to onJob again.
  rewind(len) {
    const kept = this.text.slice(0, len);
    Object.assign(this, { text: '', shared: null, changes: false, adding: false, jobs: [], scanned: 0, inMain: false, lost: false });
    this.push(kept);
  }

  // After the lead has finished: the code that puts the plan together.
  main() {
    return MAIN_BLOCK.exec(this.text)?.[1] ?? null;
  }
}

function codeOf(reply, shared) {
  const code = (/```(?:js|javascript|mjs)?[^\n]*\n([\s\S]*?)\n[ \t]*```/i.exec(reply)?.[1] ?? reply).trim();
  // Imports belong to the shared code: drop ones it already has.
  return code
    .split('\n')
    .filter(l => !(/^\s*import\s.*from\s*['"][^'"]+['"];?\s*$/.test(l) && shared.includes(l.trim())))
    .join('\n');
}

export function assemble(shared, parts, main) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}</style>
</head>
<body>
<script type="module">
${shared.trim()}

${parts.map(p => `// ---- ${p.name}\n${p.code}`).join('\n\n')}

// ---- main
${main.trim()}
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------------------------
// Checks and repairs

// Every inline JavaScript on the page should parse. Returns the problems, with page line numbers.
// Modules are checked with \`node --check\`; classic scripts in-process, as the browser reads them.
export async function syntaxErrors(html) {
  const errs = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  let i = 0;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const type = /\btype\s*=\s*["']?([^"'\s>]*)/i.exec(attrs)?.[1]?.toLowerCase() || '';
    if (/\bsrc\s*=/i.test(attrs) || !(type === '' || type === 'module' || /^(text|application)\/(x-)?(java|ecma)script$/.test(type))) continue;
    const firstLine = html.slice(0, m.index).split('\n').length + (m[0].slice(0, m[0].indexOf('>') + 1).split('\n').length - 1);
    if (type !== 'module' || !/\b(?:import|export|await)\b/.test(m[2])) {
      try {
        new vm.Script(type === 'module' ? `"use strict";${m[2]}` : m[2], { filename: 'page' });
      } catch (err) {
        const at = Number(/page:(\d+)/.exec(err.stack || '')?.[1]);
        errs.push(`${err.name}: ${err.message}${at ? ` (page line ${firstLine + at - 1})` : ''}`);
      }
      continue;
    }
    const file = path.join(WORK_DIR, `check-${process.pid}-${Date.now()}-${i++}.mjs`);
    fs.writeFileSync(file, m[2]);
    const out = await new Promise(resolve => execFile(process.execPath, ['--check', file], { timeout: 10000 }, (err, _o, stderr) => resolve(err ? String(stderr || err.message) : null)));
    fs.rmSync(file, { force: true });
    if (!out) continue;
    const lines = out.split('\n').filter(Boolean);
    const at = Number(/:(\d+)\s*$/.exec(lines[0] || '')?.[1]);
    const what = lines.find(l => /Error/.test(l)) || 'SyntaxError';
    errs.push(`${what.trim()}${at ? ` (page line ${firstLine + at - 1}: ${(lines[1] || '').trim().slice(0, 120)})` : ''}`);
  }
  return errs;
}

// Problems that certainly spoil the page but don't show until it runs: a 3D page that never draws,
// or an element looked up by its id that nothing makes (the team's page starts with an empty body).
export function blankProblems(html) {
  const code = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).join('\n');
  const problems = [];
  if (/from\s*['"]three['"]/.test(code) && !/\.render\s*\(/.test(code)) problems.push('It never draws: nothing calls renderer.render(scene, camera), so the screen stays blank. Call it at the end of every frame of the main loop.');
  const lookups = {};
  for (const m of html.matchAll(/getElementById\(\s*(['"`])([\w-]+)\1\s*\)|querySelector\(\s*(['"`])#([\w-]+)\3\s*\)/g)) lookups[m[2] || m[4]] = (lookups[m[2] || m[4]] || 0) + 1;
  // Made anywhere means the id shows up somewhere besides the lookups (id="x", el.id = 'x', #x in CSS...).
  const missing = Object.keys(lookups).filter(id => (html.match(new RegExp(`['"\`#=]${id}(?![\\w-])`, 'g')) || []).length <= lookups[id]);
  if (missing.length) problems.push(`It looks up ${missing.map(id => `#${id}`).join(', ')} by id, but nothing makes ${missing.length > 1 ? 'those elements' : 'that element'} - the page starts with an empty body. Create ${missing.length > 1 ? 'them' : 'it'} (and add ${missing.length > 1 ? 'them' : 'it'} to the page) before ${missing.length > 1 ? 'they are' : 'it is'} first used.`);
  return problems;
}

// Names the plan's pieces are made from (makeWorld, drawSky, new Frog...) that are called but never
// defined: the pieces were written apart, and one may have named its function differently. Where a
// piece wrote it under its own prefix (keys_makePiano for makePiano), the name is simply added;
// what's left is for the fixer.
const PIECE_NAME = /^(?:(?:make|draw|create|build|init|setup|spawn|add|update|play|start|show)[A-Z]\w*|[A-Z][a-z]\w*)$/;
const BROWSER = new Set(['addEventListener', 'Image', 'Audio', 'Path2D', 'OffscreenCanvas', 'KeyboardEvent', 'PointerEvent', 'MouseEvent', 'TouchEvent', 'CustomEvent', 'Event', 'AudioContext', 'OfflineAudioContext', 'OscillatorNode', 'GainNode', 'AudioBuffer', 'DOMMatrix', 'DOMPoint', 'DOMRect', 'ResizeObserver', 'IntersectionObserver', 'MutationObserver', 'Option', 'FontFace', 'ImageData', 'ImageBitmap', 'Worker', 'Range', 'Text', 'Comment', 'Node', 'Element', 'HTMLElement', 'Headers', 'Request', 'Response', 'FormData', 'XMLSerializer', 'DOMParser', 'Notification', 'Animation', 'KeyframeEffect', 'SpeechSynthesisUtterance', 'VideoFrame']);
export function repairNames(html) {
  const code = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(m => m[1])
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const called = new Set([...code.matchAll(/(?<![\w$.])(?:new\s+)?([A-Za-z_$][\w$]*)\s*\(/g)].map(m => m[1]).filter(n => PIECE_NAME.test(n) && !BROWSER.has(n) && !(n in globalThis) && !code.includes(`typeof ${n}`)));
  const defined = n => new RegExp(`(?:function\\s*\\*?\\s*${n}\\b|class\\s+${n}\\b|(?:const|let|var)\\s+${n}\\b|(?<![\\w$.])${n}\\s*=(?!=)|[{,]\\s*${n}\\s*[,}=:]|[(,]\\s*${n}\\s*[,)=]|(?<![\\w$.])${n}\\s*\\([^()]*\\)\\s*\\{)`).test(code);
  const missing = [...called].filter(n => !defined(n));
  const aliases = [];
  const left = [];
  for (const n of missing) {
    const other = new RegExp(`(?:function\\s*\\*?\\s*|class\\s+|(?:const|let|var)\\s+)([A-Za-z]\\w*_${n})\\b`).exec(code)?.[1];
    if (other) aliases.push(`const ${n} = ${other};`);
    else left.push(n);
  }
  if (aliases.length && html.includes('\n// ---- main\n')) html = html.replace('\n// ---- main\n', `\n${aliases.join('\n')}\n\n// ---- main\n`);
  else left.push(...aliases.map(a => a.split(' ')[1]));
  return { html, problems: left.length ? [`It calls ${left.join(', ')} but nothing on the page defines ${left.length > 1 ? 'them' : 'it'}: one piece named it differently (find it and use one name) or it's missing.`] : [] };
}

// Two pieces that both declared the same top-level name (like resize) stop the whole page: in a
// module that's a SyntaxError. MAIN's copy is kept (or the shared code's, or else the first
// part's), and each other piece's copy is renamed with its part's name, within that piece only.
export async function renameClashes(html) {
  const esc = s => s.replace(/\$/g, '\\$');
  for (let round = 0; round < 5; round++) {
    const errors = await syntaxErrors(html);
    const name = errors.map(e => /Identifier '([\w$]+)' has already been declared/.exec(e)?.[1]).find(Boolean);
    if (!name) return html;
    const pieces = html.split(/^(\/\/ ---- [\w-]+)$/m); // text, marker, text, marker, ...
    const label = i => (i === 0 ? 'shared' : pieces[i - 1].slice(8));
    const declares = new RegExp(`^(?:async\\s+)?(?:function\\s*\\*?\\s*${esc(name)}\\s*\\(|class\\s+${esc(name)}\\b|(?:const|let|var)\\s+${esc(name)}\\b)`, 'm');
    const owners = [];
    for (let i = 0; i < pieces.length; i += 2) if (declares.test(pieces[i])) owners.push(i);
    if (owners.length < 2) return html;
    const keep = owners.find(i => label(i) === 'main') ?? owners.find(i => i === 0) ?? owners[0];
    for (const i of owners.filter(i => i !== keep)) {
      const renamed = `${label(i).replace(/\W/g, '_')}_${name}`;
      const word = `(?<![\\w$.'"\`])${esc(name)}(?![\\w$'"\`])`;
      pieces[i] = pieces[i]
        .replace(new RegExp(`([{,]\\s*)${word}(\\s*[,}])`, 'g'), `$1${name}: ${renamed}$2`) // { resize, ... }
        .replace(new RegExp(`(^\\s*|[{,]\\s*)${word}(?=\\s*\\([^()]*\\)\\s*\\{)`, 'gm'), `$1\u0000`) // a method of that name
        .replace(new RegExp(`${word}(?!\\s*:(?!:))`, 'g'), renamed)
        .replace(/\u0000/g, name);
    }
    const next = pieces.join('');
    if ((await syntaxErrors(next)).some(e => e.includes(`Identifier '${name}'`)) || (await syntaxErrors(next)).length > errors.length) return html;
    log(`team: two pieces both declared ${name}, so the extra ${owners.length > 2 ? 'copies were' : 'copy was'} renamed`);
    html = next;
  }
  return html;
}

// Apply the edits that fit; return the ones that don't.
function applySome(page, edits) {
  let html = page;
  const failed = [];
  for (const e of edits) {
    try {
      html = applyEdits(html, [e]);
    } catch {
      const core = applyCore(html, e);
      if (core == null) failed.push(e);
      else html = core;
    }
  }
  return { html, failed };
}

// Helpers changing the same page write their edits apart, so one edit's context lines may already
// have been changed by another's, and its FIND no longer matches. Then it's applied with just the
// lines it really changes - if those (or, for lines it only adds, the line just before or after
// them) are on the page exactly once. Returns the new page, or null.
export function applyCore(html, { find, replace }) {
  const f = find.split('\n');
  const r = replace.split('\n');
  const same = (a, b) => a.trim() === b.trim();
  let a = 0;
  while (a < f.length && a < r.length && same(f[a], r[a])) a++;
  let b = 0;
  while (b < f.length - a && b < r.length - a && same(f[f.length - 1 - b], r[r.length - 1 - b])) b++;
  const gone = f.slice(a, f.length - b).map(l => l.trim());
  const added = r.slice(a, r.length - b);
  const lines = html.split('\n');
  const at = want => {
    const hits = [];
    for (let k = 0; k + want.length <= lines.length; k++) if (want.every((w, j) => lines[k + j].trim() === w)) hits.push(k);
    return hits.length === 1 ? hits[0] : -1;
  };
  // The rest of the FIND (its context) must still be where it was relative to the change, so a twin
  // block elsewhere is never the one edited.
  const telling = l => /[\w$]{3}/.test(l); // a "}" or ");" line says nothing about where it is
  // The context line nearest the change, on each side, must be exactly where it was: a twin block
  // right next door would otherwise pass for it.
  const placed = (from, to, skip = -1) => {
    // from: where FIND line a (the first changed one) sits on the page; to: where line f.length - b does
    const above = [...Array(a).keys()].filter(c => c !== skip && telling(f[c].trim())).at(-1);
    const below = [...Array(b).keys()].map(c => f.length - b + c).find(c => c !== skip && telling(f[c].trim()));
    const exact = (c, base, at0) => c === undefined || lines[at0 + c - base]?.trim() === f[c].trim();
    return exact(above, a, from) && exact(below, f.length - b, to);
  };
  if (gone.some(Boolean)) {
    const k = at(gone);
    if (k < 0 || !placed(k, k + gone.length)) return null;
    lines.splice(k, gone.length, ...added);
    return lines.join('\n');
  }
  // Only adds lines: put them after the line before them, or before the line after them.
  const ia = f.slice(0, a).map(l => l.trim()).findLastIndex(Boolean);
  const ib = f.slice(f.length - b).map(l => l.trim()).findIndex(Boolean);
  // Already there (the same edit twice, or two helpers adding the same line): it's done.
  const has = from => from >= 0 && added.every((l, j) => lines[from + j]?.trim() === l.trim());
  let k = ia >= 0 ? at([f[ia].trim()]) : -1;
  if (k >= 0 && placed(k + 1, k + 1, ia)) has(k + 1) || lines.splice(k + 1, 0, ...added);
  else if (ib >= 0 && (k = at([f[f.length - b + ib].trim()])) >= 0 && placed(k, k, f.length - b + ib)) has(k - added.length) || lines.splice(k, 0, ...added);
  else return null;
  return lines.join('\n');
}

const showEdits = edits => edits.map(e => `<<<<<<< FIND\n${e.find}\n=======\n${e.replace}\n>>>>>>> REPLACE`).join('\n\n');

// Apply edits; the ones that don't fit go to the fixer once, to be copied exactly from the page.
// Returns the page and the edits that still don't fit. runner: who fixes them (the agent way on agy
// passes agy's, as for its helpers); by default the claude fixer.
async function applyEditsWithFixer(page, edits, signal, tally, runner = null) {
  const first = applySome(page, edits);
  if (!first.failed.length) return first;
  log(`team: ${first.failed.length} of ${edits.length} edits didn't fit, asking the fixer`);
  const reply = await (runner || (o => ask('fixer', o)))({
    system: fixerSystem(),
    prompt: `<page>\n${first.html}\n</page>\n\nThese edits didn't fit, because each FIND has to be copied exactly from the page. Write them again so they fit (copy FIND exactly from the page above). If they are all already done on the page, reply with just: DONE\n\n${showEdits(first.failed)}`,
    signal,
    tally,
    timeoutSec: 60,
  }).catch(err => (signal?.aborted ? Promise.reject(err) : { text: '' }));
  const r = parseReply(reply.text);
  const scripts = h => (h.match(/<script\b/gi) || []).length;
  // The whole page, written again with the changes in: used only if it is one, and parses.
  // (fixed: the fixer's answer is in, so the page isn't exactly the edits as written.)
  if (r.html && /^\s*<(!doctype|html)/i.test(r.html) && /<\/html>\s*$/i.test(r.html) && !/^(<<<<<<<|>>>>>>>)/m.test(r.html) && scripts(r.html) === scripts(first.html) && !(await syntaxErrors(r.html)).length) {
    return { html: r.html, failed: [], fixed: true };
  }
  if (!r.edits.length) return { html: first.html, failed: /^\s*DONE\b/.test(reply.text) ? [] : first.failed, fixed: true };
  // Written again, and every one fits: done. If any still doesn't, all of the first misfits count as
  // missing (which rewritten edit stands for which original can't be told).
  const second = applySome(first.html, r.edits);
  return { html: second.html, failed: second.failed.length ? first.failed : [], fixed: true };
}

async function fix(html, problem, signal, tally) {
  const reply = await ask('fixer', { system: fixerSystem(), prompt: `<page>\n${html}\n</page>\n\n${problem}`, signal, tally, timeoutSec: 60 });
  const r = parseReply(reply.text);
  if (r.html) return r.html;
  return applySome(html, r.edits).html;
}

// ---------------------------------------------------------------------------------------------
// The helpers: each starts on its job the moment the lead has written it (crew.start(job, reader)),
// at most maxHelpers() at once. crew.running holds each job's part: { ...job, reply, code,
// startedAt, doneAt }. Team mode and the agent way (agents.mjs) both build with it.

// runner: who writes each part (the agent way on agy passes agy's); by default a claude helper.
export function helperCrew({ page, text, alt, look, signal, tally, progress = () => {}, size = PLAN_SIZE, hedgeMs = HEDGE_MS, max = maxHelpers(), maxHedges = config().team?.hedge === false ? 0 : Infinity, twinFirst = false, twinCount = twinFirst ? 1 : 0, kit = false, runner = null }) {
  const jobs = [];
  let hedges = 0; // second tries started (each one is more for the computer and the service to do)
  const running = new Map();
  let done = 0;
  // At most `max` at work at once: any further jobs wait for one to finish.
  let free = max;
  const waiting = [];
  const withHelper = async work => {
    if (free > 0) free--;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
  const start = (job, reader) => {
    jobs.push(job);
    const seen = jobs.slice();
    let startedAt = Date.now();
    let firstAt = null;
    const write = () =>
      withHelper(() => {
        startedAt = Date.now();
        const prompt = helperPrompt({ page, text: text || '(fixing a crash)', alt, look, done: field(reader.text, 'DONE'), shared: reader.shared, jobs: seen, job, size });
        // A helper that hasn't written a word after a few seconds is thinking hard, and the
        // slowest piece holds up the whole page: a second helper starts on the same job, and
        // whichever finishes first is used.
        const stops = [new AbortController(), new AbortController()];
        let wrote = false;
        const one = i =>
          (runner || (o => ask('helper', o)))({
            system: helperSystem(kit),
            prompt,
            stallSec: 20,
            onText: chunk => {
              if (i === 0) wrote = true;
              firstAt ??= Date.now();
              progress(chunk.length);
            },
            signal: AbortSignal.any([signal, stops[i].signal]),
            tally,
          }).then(reply => ({ reply, i }));
        const first = one(0);
        // (twinCount: the first jobs - the biggest, which the kid waits for - get their second helper at once.)
        const twin = seen.length <= twinCount;
        const second = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (wrote || signal.aborted || (!twin && hedges >= maxHedges)) return reject(new Error('not needed'));
            if (!twin) hedges++;
            if (!twin) log(`team: helper ${job.name} hasn't started writing after ${hedgeMs / 1000}s, starting a second one`);
            one(1).then(resolve, reject);
          }, twin ? 0 : hedgeMs);
          first.then(() => (clearTimeout(timer), reject(new Error('not needed'))), () => {});
        });
        return Promise.any([first, second]).then(
          ({ reply, i }) => {
            stops[1 - i].abort();
            return reply;
          },
          err => {
            throw err.errors?.find(e => e.message !== 'not needed') || err.errors?.[0] || err;
          },
        );
      });
    // One more try if a helper fails.
    const part = write()
      .catch(err => {
        if (signal.aborted || isQuitting()) throw err;
        log(`team helper ${job.name} failed (${err.message.replace(/\s+/g, ' ').slice(0, 120)}), trying again`);
        return write();
      })
      .then(reply => {
        done++;
        progress();
        return { ...job, reply: reply.text, code: job.kind === 'part' ? codeOf(reply.text, reader.shared ?? page ?? '') : '', startedAt, firstAt, doneAt: Date.now() };
      });
    part.catch(() => {}); // if the build stops early, nobody waits for it
    running.set(job.name, part);
    progress();
  };
  return {
    jobs,
    running,
    start,
    get done() {
      return done;
    },
  };
}

// Have the helpers' programs started and waiting (the agent way warms them while the kid talks).
export const warmHelpers = (count = maxHelpers(), ms = WARM_MS, kit = false) => keepWarm('helper', helperSystem(kit), count, ms);

export { PlanReader, codeOf, applyEditsWithFixer, fix as fixPage, EDIT_FORMAT };
// (The agent way's direct helpers - crew.mjs - are asked, and kept started and waiting, as any role is.)
export { ask as askRole, keepWarm as keepRoleWarm };

// ---------------------------------------------------------------------------------------------
// One build by the team. Resolves like the classic way does: { say, done, title, emoji, html,
// edited, backend }. Throws if the team couldn't do it (the classic way takes over).

export async function build({ page, history, text, alt, fix: crash, title = '', look = pickLook() }, emit, state) {
  const t0 = Date.now();
  const secs = (t = Date.now()) => `${((t - t0) / 1000).toFixed(1)}s`;
  const stats = { parts: [] };
  const spent = { tokens: 0 }; // output tokens written by the whole team, for the log
  const stopAll = new AbortController();
  const signal = stopAll.signal;
  let chars = 0;
  // team: the app shows the team at work, even before (or without) helpers.
  const progress = (n = 0) => {
    chars += n;
    emit({ type: 'progress', chars, helpers: crew.jobs.length, helpersDone: crew.done, team: true, leads: runs.filter(run => !run.over && !run.stop.signal.aborted).length || 1 });
  };

  // The voice answers out loud while the lead plans (but never after the build is over).
  let voiceSay = '';
  let over = false;
  const sayNow = text => {
    if (over || state.said) return;
    voiceSay = state.said = text;
    emit({ type: 'say', text });
  };
  const voice = crash
    ? Promise.resolve()
    : speakFirst({ history, text, alt, title }, sayNow, { signal, tally: spent }).catch(err => log(`team voice failed: ${err.message.replace(/\s+/g, ' ').slice(0, 200)}`));

  // Helpers start as their jobs are written.
  const prompt = userPrompt({ page, history, text, alt, fix: crash, look });
  const crew = helperCrew({ page, text, alt, look, signal, tally: spent, progress: n => progress(n) });
  const { jobs, running } = crew;
  const startJob = (job, reader) => crew.start(job, reader);

  // Helpers start up while the lead writes the shared code: straight away for something new,
  // or as soon as the lead starts a plan for a change.
  let helpersWarm = false;
  const warmHelpers = () => {
    if (helpersWarm) return;
    helpersWarm = true;
    keepWarm('helper', helperSystem(), maxHelpers());
  };
  if (!page && !crash) warmHelpers();

  // The lead - or several leads racing (team.leads): how long a lead thinks before it writes varies
  // a lot, so the first to start a plan (or to finish, for edits) is used and the others stop.
  const leads = Math.max(1, Math.min(3, Number(config().team.leads) || 1));
  const runs = [];
  let winner = null;
  // A lead that only talks (it didn't understand, or there's nothing to build) doesn't stop the
  // others: its answer is used only if none of them builds anything.
  let talker = null;
  const builds = t => HEAD('PLAN').test(t) || HEAD('CHANGES').test(t) || Boolean(parseReply(t).html) || parseReply(t).edits.length > 0;
  // Once one has talked, the others get a few seconds to start building; then the answer is used.
  let talkerTimer = null;
  let settleTalker;
  const talkerAnswer = new Promise((resolve, reject) => (settleTalker = { resolve, reject }));
  talkerAnswer.catch(() => {});
  const useTalker = () => {
    clearTimeout(talkerTimer);
    if (talker && claim(talker.i)) settleTalker.resolve(talker.reply);
    else settleTalker.reject(new Error('no answer'));
  };
  const building = run => !run.over && (HEAD('PLAN').test(run.reader.text) || HEAD('CHANGES').test(run.reader.text) || /^<<<<<<< FIND/m.test(run.reader.text));
  const claim = i => {
    if (winner == null) {
      winner = i;
      runs.forEach((run, j) => j !== i && run.stop.abort());
    }
    return winner === i;
  };
  for (let i = 0; i < leads; i++) {
    const stop = new AbortController();
    const reader = new PlanReader(
      job => startJob(job, reader),
      () => claim(i),
    );
    const run = { stop, reader };
    run.done = ask('lead', {
      system: leadSystem(),
      prompt,
      stallSec: 30,
      signal: AbortSignal.any([signal, stop.signal]),
      tally: spent,
      onText: chunk => {
        if (winner != null && winner !== i) return;
        reader.push(chunk);
        showSketch();
        if (!helpersWarm && (HEAD('PLAN').test(reader.text) || HEAD('CHANGES').test(reader.text))) warmHelpers();
        progress(chunk.length);
      },
    }).then(reply => {
      const others = runs.some((other, j) => j !== i && !other.over);
      if (winner == null && !builds(reply.text)) {
        if (field(reply.text, 'SAY') && others) {
          talker ??= { i, reply };
          talkerTimer ??= setTimeout(() => !runs.some(building) && useTalker(), 4000);
          throw new Error('it only talked');
        }
        // A reply we can't read doesn't win over one that answered, or over the others.
        if (talker || others) throw new Error("couldn't read the lead's reply");
      }
      if (!claim(i)) throw new Error('another lead was quicker');
      return reply;
    });
    run.done.then(
      () => (run.over = true),
      () => (run.over = true),
    );
    run.done.catch(() => {});
    runs.push(run);
  }
  progress();

  // A first look (team.firstLook): a quick sketch of something new, shown while the team builds
  // the real thing - but only once a lead is writing a plan, never for changes to the page.
  const stopSketch = new AbortController();
  let sketch = null;
  let sketchShown = false;
  function showSketch() {
    if (sketchShown || !sketch || over || !runs.some(run => HEAD('PLAN').test(run.reader.text) && !run.reader.changes)) return;
    sketchShown = true;
    stats.sketchMs = Date.now() - t0;
    emit({ type: 'sketch', html: sketch });
  }
  if (!crash && config().team.firstLook !== false) {
    ask('sketch', { system: sketchSystem(), prompt: sketchPrompt({ text, alt, look, title }), signal: AbortSignal.any([signal, stopSketch.signal]), timeoutSec: 60, tally: spent }).then(
      async reply => {
        const html = /^\s*SKIP\b/.test(reply.text) ? null : parseReply(reply.text).html;
        if (!html || over) return;
        const problems = [...(await syntaxErrors(html)), ...blankProblems(html)];
        if (problems.length) return log(`team: first look not shown (${problems[0].slice(0, 120)})`);
        sketch = html;
        showSketch();
      },
      err => stopSketch.signal.aborted || signal.aborted || log(`team first look failed: ${err.message.replace(/\s+/g, ' ').slice(0, 160)}`),
    );
  }

  try {
    let lead;
    // When every lead is done without building, the talker's answer (if any) is used at once.
    Promise.allSettled(runs.map(run => run.done)).then(useTalker);
    try {
      lead = await Promise.any([...runs.map(run => run.done), talkerAnswer]);
    } catch (err) {
      throw err.errors?.find(e => !/^(stopped|another lead was quicker|it only talked|no answer)$/.test(e.message)) || err.errors?.[0] || err;
    } finally {
      clearTimeout(talkerTimer);
    }
    const reader = runs[winner].reader;
    reader.push('\n');
    const leadAt = Date.now();
    stats.leadMs = leadAt - t0;
    stats.lead = winner;
    const r = parseReply(lead.text);
    let html = null;
    let edited = false;
    let how = `the lead only talked, ${secs(leadAt)}`;

    // Edits (the lead's own, or its helpers' changes) that still don't fit after the fixer: the
    // classic way takes over - one AI that sees the whole page keeps everything already on it
    // (a fresh plan would rebuild it, and things the kid made could go missing).
    const misfit = failed => new Error(`edits didn't fit: ${failed[0].find.trim().split('\n')[0].slice(0, 60)}`);
    // A few that still don't fit (at most 2, and a third of them): what fits is shown if it parses
    // - the app tries it first, and the checker makes sure the change is really there.
    const fitOrThrow = async (fitted, all) => {
      if (!fitted.failed.length) return fitted.html;
      if (fitted.failed.length > 2 || fitted.failed.length * 3 > all.length || (await syntaxErrors(fitted.html)).length) throw misfit(fitted.failed);
      log(`team: ${fitted.failed.length} of ${all.length} edits still didn't fit, shown without ${fitted.failed.length > 1 ? 'them' : 'it'}`);
      return fitted.html;
    };
    const timing = jobs => {
      stats.parts = jobs.map(p => ({ name: p.name, ms: p.doneAt - p.startedAt, startedMs: p.startedAt - t0, chars: (p.code || p.reply).length }));
      const slowest = jobs.reduce((a, p) => (p.doneAt > (a?.doneAt || 0) ? p : a), null);
      return slowest ? ` (slowest: ${slowest.name}, ${secs(slowest.startedAt)}→${secs(slowest.doneAt)})` : '';
    };

    if (reader.shared != null) {
      const main = reader.main();
      if (main == null) throw new Error('the plan has no MAIN');
      if (!reader.jobs.length) throw new Error('the plan has no parts');
      const parts = await Promise.all(reader.jobs.map(j => running.get(j.name)));
      html = assemble(reader.shared, parts, main);
      how = `lead ${secs(leadAt)}, ${parts.length} helpers${timing(parts)}`;
    } else if (reader.changes && reader.jobs.length) {
      if (!page) throw new Error('changes on a blank page');
      const changes = await Promise.all(reader.jobs.map(j => running.get(j.name)));
      const edits = changes.flatMap(c => parseReply(c.reply).edits);
      if (!edits.length) throw new Error('the helpers wrote no changes');
      html = await fitOrThrow(await applyEditsWithFixer(page, edits, signal, spent), edits);
      edited = true;
      how = `lead ${secs(leadAt)}, ${changes.length} helpers changing it with ${edits.length} edits${timing(changes)}`;
    } else if (r.html) {
      html = r.html;
      how = `lead wrote it all, ${secs(leadAt)}`;
    } else if (r.edits.length) {
      if (!page) throw new Error('edits on a blank page');
      html = await fitOrThrow(await applyEditsWithFixer(page, r.edits, signal, spent), r.edits);
      edited = true;
      how = `lead's ${r.edits.length} edits, ${secs(leadAt)}`;
    } else if (crash) {
      // A crash fix that changes nothing doesn't fix the crash: the classic way tries instead.
      throw new Error('the fix changed nothing');
    } else if (!field(lead.text, 'SAY')) {
      // Not a page, not edits, and not just talking: a reply we couldn't read.
      throw new Error("couldn't read the lead's reply");
    }

    // Every script should parse: one repair before it's shown.
    if (html) {
      html = await renameClashes(html);
      const named = repairNames(html);
      if (named.html !== html) log('team: a piece named its function differently, so the name the plan uses was added');
      html = named.html;
      const problems = [...(await syntaxErrors(html)), ...blankProblems(html), ...named.problems];
      if (problems.length) {
        log(`team: page doesn't parse (${problems.join('; ').slice(0, 200)}), asking the fixer`);
        // If the fixer itself fails, the page is shown as it is (the app tries it first, and fixes
        // what crashes): it's never thrown away for that.
        const repaired = await fix(html, `The page doesn't run: ${problems.join('\n')}\nFix just that.`, signal, spent).catch(err => {
          if (signal.aborted) throw err;
          log(`team: the fixer failed (${err.message.replace(/\s+/g, ' ').slice(0, 120)})`);
          return html;
        });
        const left = [...(await syntaxErrors(repaired)), ...blankProblems(repaired), ...repairNames(repaired).problems];
        log(`team: fixer ${left.length ? `didn't manage (${left[0].slice(0, 120)})` : 'fixed it'} at ${secs()}`);
        if (left.length < problems.length || !left.length) html = repaired;
      }
    }

    await Promise.race([voice, new Promise(resolve => setTimeout(resolve, 1500))]);
    over = true;
    stopSketch.abort();
    log(`ok   claude team ${secs()} ${how}${stats.sketchMs ? `, first look at ${secs(t0 + stats.sketchMs)}` : ''}, ${html?.length ?? 0} chars, ${spent.tokens} tokens written`);
    // Only talking: the voice may have said something else first, so say the lead's answer too.
    const talkOnly = !html && r.say;
    return {
      say: voiceSay || r.say,
      done: talkOnly && voiceSay ? r.say : r.done,
      title: r.title,
      emoji: r.emoji,
      html,
      edited,
      look,
      backend: 'claude team',
      stats: { ...stats, ms: Date.now() - t0, how, tokens: spent.tokens },
    };
  } catch (err) {
    over = true;
    stopAll.abort();
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// A careful look at a team-built page right after it appears (the app asks: POST /api/check).

// What the checker is told about the page as it runs (from the app's stage, like the overwatch).
function running(report, shot) {
  const r = report || {};
  const lines = [
    `Running at ${r.fps ?? '?'} frames per second${r.canvas ? ` on a ${r.canvas} canvas` : ''}.${perfNote(r)}`,
    `Errors while running: ${r.errors?.length ? r.errors.slice(-5).join(' | ') : 'none'}`,
  ];
  return `<how_it_is_running>\n${lines.join('\n')}\n</how_it_is_running>\n\n${
    shot ? `A screenshot of it right now is in the file ${path.basename(shot)} - look at it first.` : 'There is no screenshot, so judge from the page.'
  }`;
}

// The tester's notes for a page (what it would mark down, most important first).
// What the kid asked for earlier for this creation (a change's passes need it: a game asked for
// then is still a game, and a river they made run uphill is theirs).
const earlierAsks = list => (list.length ? `\nEarlier, for this creation, they asked for:\n${list.map(t => `- ${t}`).join('\n')}` : '');

export async function testPage({ page, asked, earlier = [], told, look, report, shot, change = false }) {
  const reply = await ask('tester', {
    system: testerSystem(),
    prompt: `<page>\n${page}\n</page>\n\nThe kid asked for: "${asked}"${earlierAsks(earlier)}\nThey were told: ${told || '(nothing)'}${look ? `\nThe look it was given: ${look}.` : ''}${
      change ? '\nThis was a change to a creation the kid already had: look at the change first, and at what it might have spoiled.' : ''
    }\n\n${running(report, shot)}`,
    tools: shot ? 'Read' : '',
    timeoutSec: 150,
  });
  return reply.text.trim().slice(0, 3000);
}

// Review a page; resolves with the fixed page (or null if nothing needs fixing) and why.
export async function reviewPage({ page, asked, earlier = [], told, look, report, shot, notes = '', change = false, polish = false }) {
  const changed = !change
    ? ''
    : polish
      ? '\nThis was a change to a creation the kid already had: polish only what changed, and don\'t resize, move or restyle what was already there.'
      : '\nThis was a change to a creation the kid already had: check that the change is really there and that what they had still works, but don\'t resize, move or restyle what was already there.';
  const reply = await ask(polish ? 'polisher' : 'checker', {
    system: polish ? polishSystem() : checkerSystem(),
    prompt: `<page>\n${page}\n</page>\n\nThe kid asked for: "${asked}"${earlierAsks(earlier)}\nThey were told: ${told || '(nothing)'}${look ? `\nThe look it was given: ${look}.` : ''}${changed}\n\n${running(report, shot)}${
      notes ? `\n\n<tester_notes>\nA careful tester played with it and noted, most important first:\n${notes}\n</tester_notes>\nFix as many of these as you can do well, most important first - not just 2 or 3.` : ''
    }`,
    tools: shot ? 'Read' : '',
    // Fixing a tester's whole list takes a while (2-5 minutes); it happens while the kid plays.
    timeoutSec: notes ? 420 : undefined,
  });
  const edits = parseReply(reply.text).edits;
  if (!edits.length) return { html: null, why: '' };
  const why = field(reply.text, 'WHY') || 'fixed a few things';
  const { html, failed } = applySome(page, edits);
  if (failed.length === edits.length) return { html: null, why, skipped: "edits didn't fit" };
  // Never make it worse: the page must parse at least as well as before.
  if ((await syntaxErrors(html)).length > (await syntaxErrors(page)).length) return { html: null, why, skipped: "the fix didn't parse" };
  return { html, why, edits: edits.length - failed.length, applied: edits.filter(e => !failed.includes(e)) };
}

function saveScreenshot(dataUrl) {
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(dataUrl || '');
  if (!m) return null;
  const file = path.join(WORK_DIR, `check-${Date.now()}.${m[1] === 'png' ? 'png' : 'jpg'}`);
  fs.writeFileSync(file, Buffer.from(m[2], 'base64'));
  return file;
}

// The team's new page crashed when the app tried it out of sight, before showing it: the fixer
// proposes a repair, the app tries that out of sight too, and only then is it accepted (accept:
// true), taking the broken page's place (and version number). With `keep`, the page only crashes
// when it's handed the kid's progress: the repair makes it carry on from there instead.
const proposals = new Map(); // `${projectId}:${version}` → the repaired page, until accepted

export async function repair({ version, errors, keep, accept = false }) {
  let p = store.currentProject();
  const v = p.versions.find(x => x.n === version);
  if (!enabled() || p.current !== version || v?.backend !== 'claude team') return { skipped: 'stale' };
  if (accept) {
    const html = proposals.get(`${p.id}:${version}`);
    if (!html || isBusy()) return { skipped: 'stale' };
    proposals.delete(`${p.id}:${version}`);
    const { n, at, ...meta } = v;
    p = store.addVersion(store.dropVersion(p, version), html, meta);
    log(`REPAIR took → v${p.current}`);
    return { version: p.current };
  }
  if (!errors) return { skipped: 'no errors' };
  const page = store.html(p);
  const t0 = Date.now();
  const took = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const problem = keep
    ? `The page crashes when it starts with the kid's saved progress (KB.keep hands it back these values):\n${JSON.stringify(keep).slice(0, 1500)}\nThe error:\n${String(errors).slice(0, 1500)}\nMake it carry on from those values instead - accept them as they are, putting things back where they were (on screen) - and change nothing else.`
    : `The page crashed when it ran:\n${String(errors).slice(0, 2000)}\nFix just that.`;
  try {
    const html = await fix(page, problem);
    if (html === page || (await syntaxErrors(html)).length > (await syntaxErrors(page)).length) {
      log(`REPAIR skip ${took()} (no usable fix)`);
      return { skipped: 'no fix' };
    }
    proposals.set(`${p.id}:${version}`, html);
    while (proposals.size > 5) proposals.delete(proposals.keys().next().value);
    log(`REPAIR fix  ${took()} ${keep ? '(with the kid\'s progress) ' : ''}${String(errors).split('\n')[0].slice(0, 120)}`);
    return { html };
  } catch (err) {
    log(`REPAIR fail ${took()} ${err.message.replace(/\s+/g, ' ').slice(0, 200)}`);
    return { skipped: 'failed' };
  }
}

// Its fixes become a new version, which the app slides in at a calm moment, keeping the kid's
// progress. Only for pages the team built, once each, and never over newer work. Then (polish)
// the finishing touches, on the page as it is after the check.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Is the current version a change (or fix) of `version` - the same creation, not something new and
// not reached by going back?
function continuesFrom(p, version) {
  for (let n = p.current, steps = 0; n && steps < 50; steps++) {
    if (n === version) return true;
    const v = p.versions.find(x => x.n === n);
    if (!v || v.from == null || !(v.continues || /check|polish|overwatch/.test(v.backend || ''))) return false;
    n = v.from;
  }
  return false;
}

// How many polish passes follow the check (team.polish: true is one, a number is that many).
export function polishPasses() {
  const v = config().team?.polish;
  return v === false ? 0 : v === true || v == null ? 1 : Math.max(0, Math.min(3, Math.round(Number(v)) || 0));
}

// The versions the app has asked about: it does that only once one is on stage, tried (and
// repaired, if it crashed) - so fixes may be carried over onto it.
const onStage = new Set();

// Are the versions after `version`, up to the current one, only fixes (a check, polish or
// overwatch fix carried over onto it)?
function onlyFixesSince(p, version) {
  for (let n = p.current, steps = 0; n !== version && steps < 50; steps++) {
    const v = p.versions.find(x => x.n === n);
    if (!v || !/check|polish|overwatch/.test(v.backend || '')) return false;
    n = v.from;
  }
  return true;
}

export async function check({ projectId, version, report, screenshot, polish = false }) {
  if (!enabled() || config().team.check === false || (polish && !polishPasses())) return { skipped: 'off' };
  let p = store.currentProject();
  if (!version || p.id !== projectId) return { skipped: 'stale' };
  onStage.add(`${projectId}:${version}`);
  // A fix carried over onto it meanwhile doesn't make it stale: the page as it is now is looked at.
  if (p.current !== version && !onlyFixesSince(p, version)) return { skipped: 'stale' };
  const v = p.versions.find(x => x.n === version);
  const at = p.current; // the version whose page is looked at
  if (polish) {
    // Only on what the team built and checked, and only as many times as asked.
    const since = p.versions.slice(p.versions.findLastIndex(x => x.backend === 'claude team') + 1);
    if (!/^claude team( check| polish)?$/.test(v?.backend || '') || since.some(x => !/^claude team (check|polish)$/.test(x.backend || ''))) return { skipped: 'not checked by the team' };
    if (since.filter(x => x.backend === 'claude team polish').length >= polishPasses()) return { skipped: 'polished enough' };
  } else if (v?.backend !== 'claude team') return { skipped: 'not built by the team' };
  const what = polish ? 'POLISH' : 'CHECK';
  const page = store.html(p);
  const shot = saveScreenshot(screenshot);
  const t0 = Date.now();
  const took = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  try {
    const kidSaid = p.history.filter(h => h.role === 'kid').map(h => h.text);
    const asked = kidSaid.at(-1) || '';
    const told = p.history.filter(h => h.role === 'buddy').at(-1)?.text || '';
    const change = Boolean(v.continues);
    const earlier = change ? kidSaid.slice(-6, -1) : [];
    // The look the creation was started with (a change keeps it).
    const look = p.versions.filter(x => x.n <= version && x.look).at(-1)?.look;
    // A polish pass starts with the tester's notes (team.tester: false skips it).
    let notes = '';
    if (polish && config().team.tester !== false) {
      notes = await testPage({ page, asked, earlier, told, look, report, shot, change }).catch(err => {
        log(`TEST fail ${took()} ${err.message.replace(/\s+/g, ' ').slice(0, 160)}`);
        return '';
      });
      if (notes) log(`TEST ${took()} ${notes.split('\n').filter(Boolean).length} notes`);
    }
    const r = await reviewPage({ page, asked, earlier, told, look, report, shot, notes, change, polish });
    if (!r.html) {
      log(r.skipped ? `${what} skip ${took()} ${r.why} (${r.skipped})` : `${what} ok   ${took()}${shot ? ' (with a screenshot)' : ''}`);
      return r.skipped ? { skipped: r.skipped } : { ok: true };
    }
    // The kid may have moved on meanwhile: never overwrite newer work. If they're getting a change
    // built, wait for it - and for the app to have it on stage, tried (and repaired, if it
    // crashed) - then the fix is carried over onto that newer version of the same creation, but
    // only if every edit of it still fits there exactly.
    const ready = () => {
      const q = store.currentProject();
      const cur = q.versions.find(x => x.n === q.current);
      return !isBusy() && (q.current === at || cur?.backend !== 'claude team' || onStage.has(`${q.id}:${q.current}`));
    };
    for (let waited = 0; !ready() && waited < 150; waited++) await sleep(1000);
    p = store.currentProject();
    let html = r.html;
    const base = p.current;
    if (p.id === projectId && base !== at && ready() && continuesFrom(p, at)) {
      try {
        html = applyEdits(store.html(p), r.applied);
        if ((await syntaxErrors(html)).length > (await syntaxErrors(store.html(p))).length) html = null;
      } catch {
        html = null;
      }
      if (html) log(`${what} carried over from v${at} to v${base}`);
    }
    if (!html || p.id !== projectId || !ready() || (base !== at && html === r.html)) {
      log(`${what} stale ${took()} ${r.why}`);
      return { skipped: 'stale' };
    }
    p = store.addVersion(p, html, { request: `(team ${polish ? 'polish' : 'check'}) ${r.why}`, backend: polish ? 'claude team polish' : 'claude team check', continues: change || base !== at });
    log(`${what} fix  ${took()} ${r.why} (${r.edits} edits${shot ? ', saw a screenshot' : ''}) → v${p.current}`);
    return { fixed: true, verdict: 'fix', why: r.why, html: store.html(p), version: p.current, base };
  } catch (err) {
    log(`${what} fail ${took()} ${err.message.replace(/\s+/g, ' ').slice(0, 200)}`);
    return { skipped: 'failed' };
  } finally {
    if (shot) fs.rmSync(shot, { force: true });
  }
}
