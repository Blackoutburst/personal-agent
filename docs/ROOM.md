# The companion's room (#124)

The companion has a small illustrated room in the app. She furnishes and changes it herself, mostly on her own wakes; the
owner visits it. The server half is the stored document, the companion's tools and the read-only HTTP action (#124); the web
client draws it on the chat stage and in the Room tab (#125, "Drawing it" below).

## Where it lives

One JSON document per owner, in the private store (`companion_room` table, `src/room.mjs`). A new owner's room starts with a
small default: a desk, a lamp and one plant. Each owner reads and changes only their own room.

## Tools (companion only)

- `room_get`: the whole room.
- `room_update`: `expectedVersion` and a list of `changes`, applied completely or not at all. With an old `expectedVersion`
  nothing changes and the answer is `{ applied: false, reason: "VERSION_CONFLICT", version, room }` (the current room).
  On success: `{ applied: true, version, ids }`: the new version and the ids of the items the changes touched (added, changed,
  moved, reordered, removed), not the whole room; call `room_get` to see it. A bad value is refused with a reason that names the field, for example
  `changes[0].item.drawing[2].fill: must be a colour like #aa33cc`, and nothing is changed.

Offered in the owner's chat and on the companion's own wakes (check-in "proactive", "followup", "heartbeat"). Not offered in
group chats, contact wakes, reminder/watch/calendar/connector/Board wakes, Minecraft turns (file tools only) or the
chat-only token API (no tools). A message sent through the token API starts a normal owner turn; that turn, and any turn
whose burst of messages contains one (request id starting with `cl-`), is not offered the room tools. The owner's own page cannot change the room: `/api/schedules` refuses these actions.

One `room_update` call may carry up to 64 KB (65536 bytes) of arguments, on every layer it passes through (the tool adapter,
the local broker); other tools keep their smaller limits. The whole room may also be 64 KB, so one detailed item fits in one
call. A call over the limit is refused with its size and the limit.

### Changes

| change | fields |
| --- | --- |
| add an item | `{ op: "add", item: { name, x, y, scale?, light?, because, drawing }, layer?: "front" \| "back" }` (the server makes the id) |
| change an item | `{ op: "change", id, name?, because?, drawing?, scale?, light? }` (at least one) |
| move an item | `{ op: "move", id, x, y, scale? }` |
| move it forward or back | `{ op: "order", id, to: "front" \| "back" \| "forward" \| "backward" }`: changes its place in the order only; id and `addedAt` stay |
| take it away | `{ op: "remove", id }` |
| wall, floor, lamp | `{ op: "set", wall?, floor?, lamp? }` (at least one) |

Unknown fields are refused. At most 30 changes per call.

## Format

```json
{
  "version": 7,
  "updatedAt": "2026-12-23T09:30:00.000Z",
  "wall": "#e8dcc8",
  "floor": "#b08968",
  "lamp": "auto",
  "items": [ /* back to front */ ]
}
```

- `version`: integer, +1 on every change, for conflicts. `updatedAt`: ISO time.
- `wall`, `floor`: `#rrggbb`. `lamp`: `"on"`, `"off"` or `"auto"` (the client decides by the time of day).

### The room (fixed parts)

Room coordinates are 400 wide by 300 high, origin top left, y down. These numbers are exported from `src/room.mjs`
(`ROOM_LIMITS.width/height`, `ROOM_WINDOW`, `ROOM_FLOOR_Y`, `ROOM_COMPANION_X`) and are the same for every room:

- The window is a fixed part of the room, not an item: top left at x 40, y 40, 110 wide, 90 high (so x 40–150, y 40–130).
- The wall is the wall colour above y 210; the floor colour starts at y 210 (`ROOM_FLOOR_Y`) and runs to the bottom.
- The companion stands around x 200 (`ROOM_COMPANION_X`) on the floor and is drawn in front of every item.
- The default desk, lamp and plant stand left (desk x 100, lamp x 130 on it) or right (plant x 330) of her, and none covers
  the window. The companion is free to place items anywhere, but should keep the window and her standing place clear.
- The window is drawn behind the items. Light and dark outside follow the time of day in the client.
- Drawing is clipped to the room: anything outside 0–400 by 0–300 is not shown.
- The lamp setting: `"on"` and `"off"` are as they say; `"auto"` is on in the evening and at night, by the client's clock.
  Items with `"light": true` glow when the lamp is on (the default lamp has it); the client decides how the glow looks.

### Item

| field | meaning |
| --- | --- |
| `id` | 1–40 of `a-z 0-9 -`, made by the server |
| `name` | plain text, 1–40 characters |
| `x`, `y` | where the item stands (its origin): 0–400, 0–300 |
| `scale` | 0.2–4; default 1 when added |
| `light` | optional, `true` for an item that glows with the lamp setting; absent means false |
| `addedAt` | ISO time the item was added (server) |
| `because` | one short line (up to 120 characters): the real thing that made it appear |
| `drawing` | 1–60 shapes |

Names, `because` lines and text are plain: no `< > &`, double quotes, backticks, braces or backslashes (the straight apostrophe
is fine), no control, bidirectional, zero-width, line or paragraph separator or tag characters, and something visible in
them. Because the owner may show the screen to others, they must not carry private details.

### Drawing

Shapes are drawn in the item's own space: (0, 0) is the item's `x`, `y` in the room, scaled by `scale`; coordinates run from
-200 to 200 (up is negative). Shapes are painted in list order (later ones in front). Shape types:

- `rect`: `x y w h` (top left corner and size, 0–400), optional `rx` (corner radius, default 0)
- `circle`: `cx cy r`
- `ellipse`: `cx cy rx ry`
- `line`: `x1 y1 x2 y2` (a line has a stroke, no fill)
- `path`: `d`, path data, parsed and checked: it starts with `M`, uses only the commands `M L H V C S Q T A Z` (and their
  lowercase forms) with exactly the right number of numbers for each (M, L, T 2; H, V 1; C 6; S, Q 4; A 7 with the two flags 0
  or 1), every number between -400 and 400, plain decimals (no exponents), up to 1000 characters. A malformed path is refused
  with a reason.
- `text`: `x y text`, optional `size` (4–60, default 12); up to 40 plain characters. `x` is the middle of the text
  (`text-anchor: middle`) and `y` its baseline (`alphabetic`).

Optional style on every shape, with these defaults when absent:

| field | meaning | default |
| --- | --- | --- |
| `fill` | `#rrggbb` or `"none"` | `#000000` for rect, circle, ellipse, path and text; `"none"` for line |
| `stroke` | `#rrggbb` or `"none"` | `"none"` |
| `strokeWidth` | 0–20 | 1 (only matters with a stroke) |
| `opacity` | 0–1 | 1 |
| `rotation` | degrees, -360–360, clockwise | 0; about the shape's centre (rect, circle, ellipse, line), about the item's origin for path and text |

All numbers are finite and in range. Limits: 40 items per room, 60 shapes per item, 64 KB per room.

### Example item

```json
{
  "id": "item-3fa9c01b2d",
  "name": "Paper boat",
  "x": 250,
  "y": 200,
  "scale": 1.2,
  "addedAt": "2026-12-23T09:30:00.000Z",
  "because": "We folded one together after the rain on Sunday",
  "drawing": [
    { "type": "path", "d": "M -30 0 L 30 0 L 18 18 L -18 18 Z", "fill": "#f4f1ea", "stroke": "#8a8577", "strokeWidth": 2 },
    { "type": "path", "d": "M 0 0 L 0 -30 L 22 0 Z", "fill": "#ffffff", "stroke": "#8a8577", "strokeWidth": 2, "opacity": 0.9 },
    { "type": "line", "x1": -34, "y1": 22, "x2": 34, "y2": 22, "stroke": "#6aa6c9", "strokeWidth": 3 },
    { "type": "text", "x": 0, "y": 38, "text": "ahoy", "size": 10, "fill": "#555566", "rotation": 0 }
  ]
}
```

## Reading it in the app

`POST /api/companion` with `{ "action": "room" }`, signed in, returns the room of that owner (read-only).

## Drawing it (#125)

`public/room-view.mjs` makes the choices (sky, weather, lamp) and the SVG elements; `public/room-ui.mjs` reads the room and
the weather, places the scene twice and shows the notes. The Windows app shows the same page.

- **Stage** (chat, from 761 px wide): the room behind the companion, a link to `#room`. **Room tab** (`#room`, every size): the
  room large. Every item is a real button over its drawing (at least 30 room units, 24 px on a 360 px phone), in item order,
  named by the item and described by its `because` line and date; pointing, tapping or focusing it shows the same in the card
  below. The companion is drawn in front, a little right of the middle (around x 220) so the default desk stays in view, bust-length pictures standing at the room's lower edge.
- **Safety:** the client checks every value again and builds elements with `createElementNS` from a fixed list of tags and
  attributes. Words are only ever text. An unknown shape is skipped, and so is an item without
  a usable place, name, `because` line, date or shape; the other items stay. Odd colours, widths and scales fall back to a default. A room
  that is not a room, or whose listed items are all unusable, counts as not loaded, and so does anything that goes wrong while
  drawing. Path data a browser cannot finish is drawn as far as it
  goes (Chrome also logs it) and touches nothing else. Everything is clipped to the room.
- **Hand-drawn look:** rectangles get slightly uneven corners and sides (under one unit), each item a thin ink outline
  and a soft shade on its lower right edge, and things on the floor a shadow. What stands on the top edge of
  a wider item (the lamp on the desk) is drawn 4 units lower with a small contact shadow, so it is on it and not behind it. The wallpaper, skirting board, planks and curtains
  are fixed parts drawn from the wall and floor colours and the companion's own colour.
- **Window:** the look comes from the weather code of the `weather` action (clear, cloudy, rain, snow, fog, storm). With no city,
  no reading, a reading older than 3 hours or an unknown code it is unknown, and the window shows only the sky of that hour.
  The hour is the owner's profile timezone: night, dawn, day or dusk from an estimated sunrise and sunset, because the snapshot
  has none. The estimate uses the season (and the hemisphere, from when the zone has summer time) for a middle latitude, so it
  can be an hour or more off far north or south; a reading younger than 75 minutes that says light or dark corrects it.
- **Lamp:** `auto` is on at dusk and at night. Items with `light: true` then glow and light up what is around them.
- **Reading:** when the stage or the tab opens, when a companion message arrives, after a reply, and every minute while the scene
  is shown (every 3 minutes after 5 idle minutes, never in a hidden tab); the weather every 10 minutes. An unchanged
  room redraws nothing. If the first read fails the stage looks as it did without a room, and the tab says so with Try again.
- **Motion (#60):** only rain and snow move, as two sheets with `transform` in a layer of their own between the wall and the
  furniture, so nothing else repaints. They play only while the page is awake (`data-motion`, 12 s after the owner does
  something or a message arrives), the page is visible and the scene is on screen (`data-moving`); then they rest like the companion.
  With reduced motion they are still. Measured in headless Chromium, rain on the stage: 60 frames a second while awake, 2 frames in 10
  seconds at rest.
