Pavan Cold Storage — Auction Sender Web
=========================================

TURSO ON RENDER (optional)
--------------------------
Use one running instance per database. Set these private environment variables
on the Render service and deploy the updated app with npm ci and npm start.

TURSO_DATABASE_URL   Database URL starting with libsql://
TURSO_AUTH_TOKEN     Database token with read and write access
WA_STORAGE_KEY       Generate once with the command below and keep it unchanged

node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"

Keep the key in a password manager. Do not commit it. Changing it prevents
the saved WhatsApp session from loading. The database token can be rotated
independently. With all three settings absent, the app uses local files.

On first startup, check for "Turso storage active" in the server log.
The app imports data/buyer_book.json from that deployment once. Make sure the
deployed file contains your latest buyers. Later edits use the website.
Link WhatsApp once in the new installation. Restart and verify WhatsApp
reconnects and the Buyer Book persists. Unlinking clears the stored session.
The retry cache, uploaded spreadsheets and send log remain local.

QUICK START
-----------
1. Install Node.js v20.18+ from https://nodejs.org
2. Open Command Prompt in this folder
3. Run:  npm install
4. Run:  npm start
5. Open: http://localhost:3000
6. First time only: scan WhatsApp QR (click WA chip top-right)

DAILY WORKFLOW
--------------
Shetkari — send prices to farmers:
  1. Step 1: fetch from Google Sheets or upload Excel
  2. Step 2: review farmers, untick anyone to skip
  3. Step 3: Send WhatsApp + Send SMS (run in parallel)

Vyapari — send confirmed lots to buyers:
  1. Same Step 1
  2. Click Vyapari tab above Step 2
  3. Click "📷 Preview image" to verify each buyer's image
  4. Click "Send WhatsApp" — sends image to each buyer

BUYER BOOK
----------
Open Manage Buyer Book, edit Names and Numbers, then click Save changes.

CONFIG
------
Edit  config.js  to change firm name, Google Sheet URL, SMS settings.

IF SOMETHING BREAKS
-------------------
Check the Command Prompt window for error messages.
All sent messages are logged to  sent_log.csv
