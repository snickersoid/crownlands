# CrownLands (New Lands)

[Русская версия](README.ru.md)

CrownLands (Russian name 'Novye Zemli') is an open-world Telegram game: land estates, characters, a horse, a gold economy and an NFT layer. This is the Telegram-side server and bot of the game.

## Stack

Node.js, Telegram Bot API, SQLite, TON

## Run

```bash
npm install
cp .env.example .env   # fill in your own values
node index.js
```

The repository does not contain any secrets, player data, databases or logs. Every runtime secret is read from environment variables (see `.env.example`).

## Links

- Game: https://lands.crownville.online

## Status

This is a snapshot of a live production game. Changes made by the game's autopilot and developers are synchronized here once a day as real code changes.

## License

All rights reserved (see `LICENSE`).
