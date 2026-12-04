# MoonHouse
Restaurant management: admin, waiter, kitchen. Realtime via Socket.IO. Data in db.json.

    npm install && npm start   # http://localhost:3000

Seed logins: admin/admin123, waiter/waiter123, chef/chef123. Change them in Admin > Staff.

## QR self-order

Set the public site URL in Admin > Settings, then use **Print table QR codes** in the Tables tab. Each table gets a permanent QR code. Customers can scan it to view the available menu, add item and kitchen notes, and send an order to the kitchen. The public URL must be reachable from customer phones; `localhost` only works on the server itself.

For automatic KOT/BOT printing with a hosted site such as Render, enter the kitchen and bar printer IP addresses under Admin > Settings. Then run the print agent on a computer in the restaurant network that can reach those printers:

```powershell
$env:PRINT_SERVER_URL = 'https://moonhouse.onrender.com'
$env:PRINT_USERNAME = 'admin'
$env:PRINT_PASSWORD = 'your-admin-password'
npm run print-agent
```

The agent sends each queued KOT/BOT once and acknowledges it to the hosted server. Keep the agent running while the restaurant is open.
