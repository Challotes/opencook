# Direction

> Where this project is going and why. Read this before suggesting features or architecture changes.

## The Vision

**Tagline:** *A platform that builds itself, then lets anyone do the same.*
**Subtitle:** *Agentic Fairness*

Start with literally nothing — just a board for posting ideas. Every post is logged on-chain (BSV). A fairness agent tracks contributions. The platform evolves based on what users request. Eventually, any post can become its own project with the same model.

**"The first proof that this works is the platform itself."**

The platform is not built then launched. It is planted as a seed and grown with the community. Every person who posts an idea, suggests a feature, or helps shape direction becomes a contributor with on-chain proof of participation. Contributions are tracked from post #1.

## Who This Is For

Everyone. Not just developers.

The person in Lagos with a brilliant idea but no money for a patent. The ex-Google architect who disagrees with how things are built but has no platform to prove it. The graphic designer browsing spawned projects at midnight, offering their eye for UI. The attorney who spots a legal gap. The music artist who wants fair royalties. The marketer who knows how to make things spread. The property owner with an idea for how rentals should work. The teenager with vibes and nothing else.

**OpenCook doesn't care who you are. It cares what you did.**

Every contribution is timestamped on-chain. An anonymous user posting as `anon_k` gets the same credit as anyone else. No resumes, no interviews, no gatekeepers. You contribute, you're credited. The poorest person with the best idea gets exactly the same credit as the richest person with the same idea.

This is a permissionless global workforce:
- The idea people who can't code but know exactly what should exist
- The coders who can build it
- The designers who make it usable
- The marketers who make it spread
- The users who just have vibes — and vibes are signal too
- The experts who flip through 10 spawned projects a day offering their skills anonymously

You don't apply. You don't interview. You just show up, contribute, and the system tracks it forever.

## The North Star

The endgame isn't one platform. It's a universal system where **whoever contributes first, gets credit — provably, permanently, across every project that uses their work.**

An idea posted on-chain has a timestamp. If someone codes that idea later, the original poster gets credit — the idea came first. If code exists before someone posts it as an idea, the coder gets credit. On-chain timestamps are the arbiter. No disputes, no committees, no politics.

This works across forks. OpenCook is open source. Anyone can fork it, improve it, launch their own version. That's not a threat — it's the model working. Contributors don't pick sides. They post ideas, write code, and are credited by the same rules in every project that uses their contribution. The best projects attract the most activity. Competition drives quality, not lock-in.

**How it works:**
- Every contribution is timestamped on-chain (posts, code commits linked to BSV identity)
- Priority is provable — who was first is a fact, not an opinion
- The fairness system distributes revenue to contributors in real-time
- As new contributions come in, everyone's share adjusts live
- If code gets removed, contributions adjust downward
- This happens across all forks and spawned projects simultaneously

**Why open source is the only strategy:**
- Every fork proves the model works — that's compounding credibility
- The value isn't the code (anyone can copy it) — it's the community, the on-chain history, and the rules everyone plays by
- OpenCook designed the fairness rules. That's the moat. The code is just the implementation.

**What exists today:** On-chain posts, contribution scoring, trustless split payments, zero-friction identity (key generated silently, encrypted in place when protected — no rotation, no migration chains). The foundation.

**What comes next:** Cross-project contribution tracking, code-commit linking to on-chain identity, a shared protocol for forks to recognise each other's contributors. Phase 7 of the build roadmap (see `ROADMAP.md` — "The Recursive Model") is the first step toward this. (Note: this Phase 7 is from the build roadmap, distinct from the fairness-system phases listed in the next section.)

## Where We Are Now

OpenCook is the first project built on this model — the proof that it works before anyone else uses it.

**The fairness system is live but in trial mode.** Right now it rewards posting and boot activity. This is the working proof of concept — real money flows, real payments split, real on-chain records. But it's Phase 1.

**What's coming** (fairness-system phases — separate numbering from the build roadmap):
- Fairness Phase 1 (now): Fairness rewards posts and boots. Proves the mechanics work. Rules are being refined.
- Fairness Phase 2: Fairness starts tracking real contributions — code that ships, ideas that get built, bugs that get fixed. The AI agent evaluates actual impact, not just activity.
- Fairness Phase 3: The AI adjusts its own parameters within bounded ranges. Boot signals are one input into governance alongside project owners and human oversight. The balance between agentic and human control will evolve.
- Fairness Phase 4: Fully agentic — the agent sets the parameters and humans step in only on disputes (matches FAIRNESS.md).

**Important for contributors:**
- The existing fairness splits are a working prototype, not the final system
- Contribution scores will evolve as the scoring model matures
- Some or all existing parameters may be updated or refined
- Everything is work in progress — that's the point. The platform builds itself.

Once this model is proven on OpenCook, any idea posted here can spawn its own project using the same fairness system. OpenCook is the seed. The vision is the forest.

## The Core Loop

1. User posts idea
2. Logged on-chain (immutable record)
3. Fairness agent watches (learns who contributed what)
4. Features get built (by team, agents, or community)
5. Platform evolves
6. Contributors get credit (based on on-chain history)
7. Repeat

## Onboarding Philosophy

The biggest barrier to crypto adoption is complexity. We eliminate it:

- Visit site → see a text box → type idea → click Post → done
- BSV keypair generated automatically behind the scenes
- No wallet downloads. No seed phrases. No "buy crypto first."
- Server pays for on-chain transactions (~$0.0005 per post)
- Target: ~15% conversion vs industry ~0.3% (50x improvement)

## The Recursive Model

Once the platform works, any post can become its own project. Someone posts an idea, it gets booted (economic signal), and if it gains enough traction it spawns into its own platform with the same contribution tracking, fairness agent, and model.

"Every idea is a seed. Every seed can grow into a forest."

### What could be built

It doesn't matter what the idea is. The model works for anything:

- **A travel app** — "locals should review restaurants, not tourists." Someone posts it, it gets booted, a project spawns. A designer contributes the UI. A developer builds the backend. The original idea is on-chain with a timestamp, so who was first is provable.
- **A music platform** — "artists should own their distribution." Every listen splits revenue: the artist, the person who had the idea, the developers who built it, the designer who made it beautiful. All in one transaction.
- **Social media** — "users should own the algorithm." Spawns, contributors build it, the fairness system distributes revenue to everyone who helped. No venture capital needed.
- **A cooking community** — recipe creators are credited when their recipes get used. Meal planning apps spawn from it, and the credit traces back to the original contributors.
- **Anything** — a marketplace, a booking system, a game, a tool. The subject doesn't matter. The model is the same: post the idea, build it together, every contribution credited.

### How project ownership works

The person who spawns a project becomes the project owner. They can:
- Direct development priorities
- Set the initial fairness parameters for their project
- Use OpenCook's community as their first users and contributors
- Drop tokens to their users if they want (BSV-21 — nothing stops them)
- The fairness system tracks contributions automatically — no payroll, no invoicing

### Yeah, we pump. We pump real value.

There's no OpenCook token today and no presale. The value starts with the contribution: credit comes from doing.

Tokens are welcome. A project owner can issue their own on their spawned project — loyalty points, governance tokens, whatever — that's their choice, and the door stays open at the platform level too. Whatever sits on top, the base layer is real work, recorded on-chain. Boosts split in BSV today.

You can sit on the platform and talk. You can share ideas. You can contribute code. You can just have vibes. It's all signal. The system tracks what matters.

## Open Source Strategy

This project will be open source. The repo is designed to be **AI-native** — when anyone clones it, their AI assistant should immediately understand full context, direction, and what to work on.

Context lives in the repo (CLAUDE.md, DIRECTION.md, DECISIONS.md, ROADMAP.md). AI is instructed to update these as it works, so documentation stays current automatically.

Enforcement is phased: start with instructions only, add hooks when contributors arrive, add CI when patterns of breakage emerge.

## Competitive Positioning

OpenCook combines elements that exist separately elsewhere, but nobody has put them all together on a chain where the economics actually work.

### Why existing approaches failed

| Platform | What they tried | Why it failed | OpenCook's response |
|----------|----------------|---------------|-------------------|
| **Steemit/Hive** | Community-rewarded on-chain posts | Whale-dominated voting, inflationary tokens, reward farming | AI-adjudicated fairness, real revenue not inflation, no stake-weighted politics |
| **SourceCred** | Algorithmic contribution scoring | Its "Grain" had no outside revenue behind it, organization dissolved | Real BSV micropayments, sustainable revenue from boot fees |
| **Coordinape** | Peer-based contribution allocation | Subjective, political, doesn't scale | AI removes human politics from distribution |
| **Twetch** | BSV on-chain social with micropayments | Required wallet upfront, killed onboarding | 2-click onboarding, identity generated silently |
| **Friend.tech/DeSo** | Social tokens, speculation on creators | Pure speculation, no intrinsic value, bubbles pop | Rewards actual contribution, not speculation |
| **Botto** | AI + community + value distribution | Token-weighted voting (plutocracy risk), aesthetic not contribution | AI evaluates contribution quality, inverted agency model |

### What makes OpenCook possible (and why nobody else did it)

**BSV's micropayment economics.** A single transaction splitting payment to 30 contributors costs ~$0.003 on BSV. This is economically impossible on Ethereum (gas) or BTC (block space). The reason Steemit used token inflation, SourceCred used synthetic "Grain", and Coordinape uses peer tokens is that real-money micropayment splitting to dozens of contributors doesn't work on high-fee chains. BSV removes that constraint.

### The 4 genuine innovations

1. **Agentic Fairness as a governance framework** — The 4-phase autonomy ramp (human-set → AI suggests → AI adjusts → fully agentic) with constraint-bounded parameter tuning. No other project has productized this.
2. **Zero-friction crypto identity** — Keypair generates silently on first visit. User never knows they "have crypto." Progressive security upgrade when it matters.
3. **On-chain key migration** *(prior art — shipped on mainnet, then superseded)* — Old key cryptographically signs a handoff to a new key, posted on-chain; contribution history followed across rotations. Built and operated on BSV mainnet, then removed at launch (2026-06-14) in favour of encrypt-in-place (simpler UX, no rotation). Retained as timestamped prior art — see FAIRNESS.md. *(Current identity model: the key/address never changes; a passphrase encrypts the existing key in place.)*
4. **Real-money contribution splitting** — Single BSV transaction, dozens of outputs, sub-cent fees. Revenue-based, not inflationary. The fairness model cannot be faithfully replicated on other chains.

### The proof moment

The innovation lives or dies on one demo: **a user posts an idea, someone boots it, and the user receives satoshis without ever having set up a wallet.** Everything else is table stakes until that flow works end-to-end.

## What This Is NOT

- Not a crypto wallet app
- Not a social media platform (yet — it may evolve into one)
- Not a fundraising tool
- Not built on bOpen.ai — bOpen is the toolkit, the product is OpenCook
