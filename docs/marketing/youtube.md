# YouTube upload kit (channel: All About 360 Consulting)

Every video is filmed from the public demo's made-up household (or, for the install, a throwaway test machine), so no
real data appears. Files:

| Video | File | Thumbnail | Subtitles |
|---|---|---|---|
| Tour (66 s) | `video/oikos-tour.mp4` | `youtube/oikos-tour-thumbnail.png` | `youtube/oikos-tour.en.srt` |
| Install (33 s) | `video/oikos-install.mp4` | `youtube/oikos-install-thumbnail.png` | `youtube/oikos-install.en.srt` |
| Portfolio X-Ray (13 s) | `video/oikos-clip-xray.mp4` | `youtube/oikos-xray-thumbnail.png` | `youtube/oikos-xray.en.srt` |
| Cash flow forecast (14 s) | `video/oikos-clip-forecast.mp4` | `youtube/oikos-forecast-thumbnail.png` | `youtube/oikos-forecast.en.srt` |
| Retirement planner (18 s) | `video/oikos-clip-retirement.mp4` | `youtube/oikos-retirement-thumbnail.png` | `youtube/oikos-retirement.en.srt` |
| Performance (12 s) | `video/oikos-clip-performance.mp4` | `youtube/oikos-performance-thumbnail.png` | `youtube/oikos-performance.en.srt` |

## Settings for every upload

- **Audience:** No, it's not made for kids
- **Category:** Science & Technology · **Language:** English · **Caption certification:** none needed
- **Subtitles:** Subtitles → Add language → English → Upload file → *With timing* → the `.en.srt` file.
  (YouTube's automatic captions would mishear "Oikos".)
- **Altered or synthetic content:** No. The narrator is a synthetic voice, but it imitates no real person and shows no
  real event; the description says so anyway.
- **Playlist:** create "Oikos" and add all six; the tour first.
- **Visibility:** Public for the tour and the install; the clips can be Public or Unlisted (to link from posts only).
- After uploading the tour: Customization → Layout → **Channel trailer** = the tour.

The clips are 16:9, so YouTube treats them as ordinary short videos, not Shorts (Shorts must be vertical).

---

## 1. Tour

**Title:** Oikos – self-hosted personal finance for your household (60-second tour)

**Description:**
```
Oikos brings your bank accounts, cards, investments and pensions into one place, in your own currency, on your own server. Free and open source (AGPL-3.0). No subscription, and no company holding your bank login.

▶ Try the demo (made-up household, one click, no sign-up): https://demo.allabout360c.com
▶ Code and install guide: https://github.com/atsob/Oikos
▶ About Oikos: https://allabout360c.com/oikos/
▶ Install on Linux with Docker:
curl -fsSL https://raw.githubusercontent.com/atsob/Oikos/main/install.sh -o install.sh && bash install.sh

Chapters
0:00 Intro
0:13 Dashboard and accounts
0:28 Investments and spending
0:41 Cash flow forecast and retirement planner

Everything in this video is the public demo's made-up household. The narration is a synthetic voice.

#selfhosted #personalfinance #opensource
```

**Tags:** Oikos, self-hosted, personal finance, open source, budgeting app, portfolio tracker, net worth, cash flow
forecast, retirement planner, Monte Carlo, Docker, homelab, privacy, multi-currency, FIRE

---

## 2. Install

**Title:** Install Oikos with one command (self-hosted personal finance, Docker)

**Description:**
```
From an empty Linux machine with Docker to a running Oikos over HTTPS, with one command. The installer asks a few questions (folder, time zone, first admin), writes its settings with a random database password, makes its own HTTPS certificate, and starts Postgres, Oikos and its scheduler.

curl -fsSL https://raw.githubusercontent.com/atsob/Oikos/main/install.sh -o install.sh && bash install.sh

Update later: bash install.sh --upgrade
All options: bash install.sh --help

▶ Code and full install guide: https://github.com/atsob/Oikos
▶ Try it first, no install: https://demo.allabout360c.com
▶ About Oikos: https://allabout360c.com/oikos/

Recorded on a fresh test machine (long download waits shortened). The narration is a synthetic voice.

#selfhosted #docker #homelab
```

**Tags:** Oikos, install, Docker, docker compose, self-hosted, homelab, Linux, personal finance, open source

---

## 3. Clips

Same links block at the end of each description:
```
▶ Try the demo: https://demo.allabout360c.com
▶ Code: https://github.com/atsob/Oikos
▶ About Oikos: https://allabout360c.com/oikos/
Made-up demo data; synthetic voice.
```

| Clip | Title | First line of the description |
|---|---|---|
| X-Ray | What do your funds really own? Portfolio X-Ray in Oikos | Oikos looks inside your ETFs and funds: sectors, countries and Morningstar style, together with the shares you hold directly. |
| Forecast | See your balance months ahead: cash flow forecast in Oikos | Scheduled payments, recurring templates and patterns found in your history, projected six or twelve months ahead. |
| Retirement | Will your money last? Monte Carlo retirement planner in Oikos | A thousand simulated markets show the chance your savings last; change one number, such as retiring at 62, and see. |
| Performance | Investment performance over any period in Oikos | This year, twelve months or three years, with the winners and losers behind the figure. |

**Tags for all clips:** Oikos, personal finance, open source, self-hosted, portfolio tracker, plus the clip's own
subject (ETF look-through / cash flow forecast / retirement planner, Monte Carlo / investment performance).

---

## After uploading

- **README:** GitHub can't play YouTube inside a README; link the thumbnail instead:
  `[![Oikos in 60 seconds](docs/marketing/youtube/oikos-tour-thumbnail.png)](https://youtu.be/<video id>)`
  Send me the video address and I'll add it, with the line on Docker Hub.
- **Posts:** use the YouTube link in the Reddit, Hacker News and LinkedIn drafts (`launch-content.md`), or attach the MP4
  directly on LinkedIn, which plays native video better than links.
