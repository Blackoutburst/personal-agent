# #125: the room, drawn

Real server and web client in headless Chromium, with the server's own default room (desk, lamp, one plant). The clock and the
weather answer are test data, and the Group and Studio tabs are switched on to show the fullest bar.
Desktop is 1280 by 860; `360` is 360 by 740 at 2x.

| | day | night | rain | snow |
| --- | --- | --- | --- | --- |
| Room tab, desktop | `room-desktop-day.jpg` | `room-desktop-night.jpg` | `room-desktop-rain.jpg` | `room-desktop-snow.jpg` |
| Room tab, 360 px | `room-360-day.jpg` | `room-360-night.jpg` | `room-360-rain.jpg` | `room-360-snow.jpg` |

Stage: `stage-desktop-day.jpg`, `stage-desktop-night-rain.jpg`.

Tab bar with six tabs and a count on Group, at 360, 375, 390, 412, 430, 480 and 600 px: `tabs-360-to-600.png`.
`test/nav-width.test.mjs` measures it at these and more widths.
