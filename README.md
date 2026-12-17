# My feed

Your own news and scores app: IPL, Premier League, India cricket and football, ISL, Netflix and Marvel.
It runs for free on GitHub. Every 30 minutes GitHub fetches the latest Google News stories for each topic, and your phone gets a notification when there's something new.
It doesn't need Claude or any other app.

---

## One-time setup (about 15 minutes)

Do steps 1–4 on a computer if you can, since copying and pasting is easier there. Step 5 is on your phone.

### 1. Put the app on GitHub
1. Go to **github.com → New repository**. Name it `my-feed`, set it to **Public** (free hosting needs that), and click **Create repository**.
2. On the new repo page, click **uploading an existing file**.
3. Unzip `my-feed.zip` and drag **everything inside the folder** into the page, including the `.github` folder.
   *Tip: if the `.github` folder doesn't upload (hidden folders sometimes don't), create the file yourself with **Add file → Create new file**, name it `.github/workflows/update.yml`, and paste in that file's contents.*
4. Click **Commit changes**.

### 2. Turn on hosting and the auto-update
1. **Settings → Pages**: under *Branch* choose **main** and **/(root)**, then click **Save**. After a minute your app's address appears: `https://YOUR-NAME.github.io/my-feed/`
2. **Settings → Actions → General → Workflow permissions**: choose **Read and write permissions**, then click **Save**.
3. **Actions** tab: click **Update feed → Run workflow**. In about a minute you'll see a green tick, and the app now has news.

### 3. Make your notification keys
1. Open your app address, tap **⚙ (Settings)**, scroll to *One-time: notification keys*, and tap **Make keys**.
2. In GitHub go to **Settings → Secrets and variables → Actions → New repository secret** and add:
   - `VAPID_PUBLIC_KEY`: the public key
   - `VAPID_PRIVATE_KEY`: the private key (keep this one secret: only in GitHub Secrets, never in a file)
3. Open **config.json** in the repo (pencil icon), paste the **public** key between the quotes of `"vapidPublicKey": ""`, and commit.

### 4. Install on your Android phone and turn on notifications
1. Open your app address in **Chrome** on the phone.
2. Chrome menu **⋮ → Add to Home screen → Install**. "My feed" now has its own icon and opens full-screen like any other app.
3. Open the app from the icon, tap **⚙ → Turn on notifications**, and allow them.
4. Tap **Copy code**, then in GitHub add one more secret, `PUSH_SUBSCRIPTIONS`, and paste the code in.

That's it. Run **Actions → Update feed → Run workflow** once more if you want to check everything works. You'll get a notification the next time there's news.

---

## Day to day
- **Open the app** to see the latest stories. Tap one to read it, and pull fresh updates with **↻**.
- **Notifications** group new stories into one alert, at most once an hour and up to 10 a day. There are none between 11 PM and 7 AM; news from the night arrives in one alert in the morning.
- **Hide topics** on your phone: **⚙ → Topics shown**.

## Changing topics
Edit **topics.json** in GitHub. Each topic looks like this:
```json
{ "id": "f1", "name": "Formula 1", "color": "#e10600", "query": "Formula 1 race result" }
```
- `id`: a short unique word
- `query`: what you'd type into Google News. Quotes keep words together and `OR` gives alternatives, e.g. `"Mumbai Indians" OR MI`

New topics appear after the next update (within 30 minutes).

## Changing notification settings
Edit `notify` in **config.json**:
- `quietHoursStart` / `quietHoursEnd`: hours (24-hour clock, IST) with no alerts
- `maxPerDay`: the most alerts in a day
- `minMinutesBetween`: the shortest gap between two alerts
- `enabled`: `false` turns alerts off

## If something stops working
- **"Updates are older than usual"** in the app: open the **Actions** tab and look for a red ✗. Click it to see why. Re-running it usually fixes a one-off failure.
- **No notifications:** make sure all three secrets are set and the app shows "Notifications are on". If you reinstalled the app or cleared Chrome data, turn notifications on again and replace the `PUSH_SUBSCRIPTIONS` secret with the new code.
- **Two phones:** put both codes in `PUSH_SUBSCRIPTIONS` as a list: `[code1, code2]`.
- GitHub sometimes runs scheduled updates a few minutes late. That's normal.

## What's inside
| File | What it does |
|---|---|
| `index.html` | The app screen |
| `sw.js`, `manifest.webmanifest`, `icons/` | Make it installable, work offline and show notifications |
| `topics.json`, `config.json` | Your topics and settings |
| `scripts/update.mjs` | Fetches Google News and sends notifications |
| `.github/workflows/update.yml` | Runs that script every 30 minutes |
| `data/` | Created automatically: the latest stories |

Your calendar stays private: the Calendar card opens the Google Calendar app instead of copying your events into this public repo.
