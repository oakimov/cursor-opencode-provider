#### Models

# Claude 4.5 Haiku

* Model ID: claude-4-5-haiku

* Context window: 200k

* Max context: -

* Provider: Anthropic

* Capabilities: thinking, images

* Speed: fast

* Cost: low

* Intelligence: moderate

> [!NOTE]
>
> Grok Build recommends using [Claude Haiku 5.5](/build/agents-window/models/claude-haiku-5-5). It's the latest Haiku, with stronger results at a lower per-token price.

## Pricing

Claude 4.5 Haiku is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude 4.5 Haiku (Anthropic): input $1/M, cache write $1.25/M, cache read $0.1/M, output $5/M


#### Models

# Claude Fable 5.1

* Model ID: claude-fable-5-1

* Context window: 300k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Claude Fable 5.2](/build/agents-window/models/claude-fable-5-2). It is Anthropic's latest Mythos-class model, with 20% lower input and output rates. Fable 5.1 remains available.

Claude Fable 5.1 is Anthropic's latest Mythos-class model and replaces [Fable 5](/build/agents-window/models/claude-fable-5). It is built for long-running, complex, and asynchronous coding and knowledge work. Input and output rates match Fable 5. Prompt-cache reads are 75% cheaper.

## Enabling Fable 5.1

Fable 5.1 has the same privacy considerations as other Fable models because of how Anthropic handles data retention. If Privacy Mode is enabled for your account, team, or organization, you will need to approve Fable 5.1's Data Retention Policy in the Grok Dashboard before you can use the model. You can view the policy in the [Grok Dashboard](https://grok.com/dashboard/?settings=privacy\&openModelConsent=claude-fable-5).

For Teams accounts, approving the model policy applies to the entire Team.

For Enterprise accounts, model availability is approved at the Organization level but continues to be controlled at the team and group level in the [Model Access controls](/build/agents-window/enterprise/model-and-integration-management#model-access-control).

To enable Fable 5.1, approve it in [My settings](https://grok.com/dashboard/?settings=privacy\&openModelConsent=claude-fable-5) for your account, [Workspace settings](https://grok.com/dashboard/workspace-settings?openModelConsent=claude-fable-5) for a team, or [Organization settings](https://grok.com/dashboard/organization/settings?openModelConsent=claude-fable-5) for an organization.

## Strengths

* Cleaner communication than Fable 5 on long-running agent sessions.
* Built for autonomous, multi-step work. It holds intent across long sessions and drives tasks to completion with fewer check-ins.
* Deep reasoning. A thinking variant is available for problems that reward extra deliberation.

## Limitations

* Same Anthropic data-retention opt-in as other Fable models. Privacy Mode and Enterprise customers need admin approval before use.
* Input and output rates are about 2.5x [Claude Opus 5.5](/build/agents-window/models/claude-opus-5-5), which now scores higher on [CursorBench](https://cursor.com/cursorbench).

## Data retention

Anthropic's policy for Fable models is described in detail [here](https://privacy.claude.com/en/articles/15425996-data-retention-practices-for-covered-models) and as follows:

* Retained customer data is being deleted after 30 days, automatically and permanently, unless subject to a safety investigation or legal hold
* Retained customer data is not readable by any person by default
* Retained enterprise data is not being used to train Claude
* Retained customer data is not being shared with other customers

Enabling and using Fable 5.1 does not change your Privacy Mode settings or Grok Build's own retention of your data.

Because of how Fable 5.1 handles data, it is off by default in every Team that has Grok Build [Privacy Mode](/build/agents-window/enterprise/privacy-and-data-governance) enabled and for every Enterprise customer, regardless of Privacy Mode settings.

Fable 5.1 is on by default for every individual customer or Team account for which Privacy Mode is disabled.

For customers on the Enterprise plan or with Privacy Mode enabled, it requires explicit opt-in and the model won't be available until an admin explicitly enables it. Here's what to know before enabling it:

* **Data retention.** When Fable 5.1 is used, regardless of your Grok Build [Privacy Mode](/build/agents-window/enterprise/privacy-and-data-governance) settings, Anthropic stores agent input and output data to support automated and human harm-prevention processes. This data is not used to train or improve Anthropic's models or products.
* **Opt-in is team-wide.** Enabling Fable 5.1 requires opting in to Anthropic's data retention terms, and this applies to your entire team. Enterprise admins can restrict which user groups are able to use the model with [model access control](/build/agents-window/enterprise/model-and-integration-management#model-access-control).

## Automatic fallback to Opus

Fable 5.1 runs with tight security guardrails. When a request trips one of those guardrails, Grok Build routes it to Claude Opus automatically so your work continues without an error. You don't need to retry or switch models yourself.

## Tools

Fable 5.1 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Fable 5.1 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Fable 5.1 (Anthropic): input $10/M, cache write $12.5/M, cache read $0.25/M, output $50/M

Fable 5.1 bills at $10 per million input tokens and $50 per million output tokens, the same as Fable 5. Prompt-cache reads are $0.25 per million tokens, 75% below Fable 5's $1.00 cache-read rate. Cache writes stay at $12.50 per million tokens.

Fable 5.1 supports a thinking variant for deeper reasoning. Grok Build recommends the high thinking variant for the strongest results.


#### Models

# Claude Fable 5.2

* Model ID: claude-fable-5-2

* Context window: 300k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

Claude Fable 5.2 is Anthropic's latest Mythos-class model and replaces [Fable 5.1](/build/agents-window/models/claude-fable-5-1). It plans, delegates to subagents, and works through ambiguous, multi-step problems for hours when a task calls for it. Input and output cost 20% less than Fable 5.1.

## Enabling Fable 5.2

Fable 5.2 has the same privacy considerations as other Fable models because of how Anthropic handles data retention. If Privacy Mode is enabled for your account, team, or organization, you'll need to approve Fable 5.2's Data Retention Policy in the Grok Dashboard before you can use the model. You can view the policy in the [Grok Dashboard](https://grok.com/dashboard/?settings=privacy\&openModelConsent=claude-fable-5).

For Teams accounts, approving the model policy applies to the entire Team.

For Enterprise accounts, model availability is approved at the Organization level but continues to be controlled at the team and group level in the [Model Access controls](/build/agents-window/enterprise/model-and-integration-management#model-access-control).

To enable Fable 5.2, approve it in [My settings](https://grok.com/dashboard/?settings=privacy\&openModelConsent=claude-fable-5) for your account, [Workspace settings](https://grok.com/dashboard/workspace-settings?openModelConsent=claude-fable-5) for a team, or [Organization settings](https://grok.com/dashboard/organization/settings?openModelConsent=claude-fable-5) for an organization.

## Limitations

* Same Anthropic data-retention opt-in as other Fable models. Privacy Mode and Enterprise customers need admin approval before use.
* Input and output rates are about 2x [Claude Opus 5.5](/build/agents-window/models/claude-opus-5-5).

## Effort and thinking

Fable 5.2 always thinks before it answers. It decides how long to think on its own, so there's no thinking toggle. The effort setting controls depth: low, medium, high, extra high, and max.

Start with high. Fable 5.2's effort levels behave differently from Fable 5.1's, so don't carry over your Fable 5.1 setting. Save extra high and max for your hardest long-running tasks, where the extra time and tokens pay off.

## Data retention

Anthropic's policy for Fable models is described in detail [here](https://privacy.claude.com/en/articles/15425996-data-retention-practices-for-covered-models) and as follows:

* Retained customer data is being deleted after 30 days, automatically and permanently, unless subject to a safety investigation or legal hold
* Retained customer data is not readable by any person by default
* Retained enterprise data is not being used to train Claude
* Retained customer data is not being shared with other customers

Enabling and using Fable 5.2 does not change your Privacy Mode settings or Grok Build's own retention of your data.

Because of how Fable 5.2 handles data, it is off by default in every Team that has Grok Build [Privacy Mode](/build/agents-window/enterprise/privacy-and-data-governance) enabled and for every Enterprise customer, regardless of Privacy Mode settings.

Fable 5.2 is on by default for every personal or Team account with Privacy Mode disabled.

For customers on the Enterprise plan or with Privacy Mode enabled, it requires explicit opt-in and the model won't be available until an admin enables it. Here's what to know before enabling it:

* **Data retention.** When Fable 5.2 is used, regardless of your Grok Build [Privacy Mode](/build/agents-window/enterprise/privacy-and-data-governance) settings, Anthropic stores agent input and output data to support automated and human harm-prevention processes. This data is not used to train or improve Anthropic's models or products.
* **Opt-in is team-wide.** Enabling Fable 5.2 requires opting in to Anthropic's data retention terms, and this applies to your entire team. Enterprise admins can restrict which user groups are able to use the model with [model access control](/build/agents-window/enterprise/model-and-integration-management#model-access-control).

## Automatic fallback to Opus

Fable 5.2 runs with tight security guardrails. When a request trips one of those guardrails, Grok Build routes it to Claude Opus automatically so your work continues without an error. You don't need to retry or switch models yourself.

## Tools

Fable 5.2 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Fable 5.2 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Fable 5.2 (Anthropic): input $8/M, cache write $10/M, cache read $0.2/M, output $40/M

Fable 5.2 bills at $8 per million input tokens and $40 per million output tokens, down from $10 and $50 on Fable 5.1. Prompt-cache reads are $0.20 per million tokens and cache writes are $10 per million tokens.


#### Models

# Claude Fable 5

* Model ID: claude-fable-5

* Context window: 300k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Claude Fable 5.2](/build/agents-window/models/claude-fable-5-2). It is Anthropic's latest Mythos-class model, with lower rates than Fable 5. Fable 5 remains available.

Claude Fable 5 is Anthropic's most capable generally available model for autonomous knowledge work and coding. It is a Mythos-class model with strong safeguards, built to handle long-running, complex, and asynchronous tasks where earlier models needed more frequent check-ins.

Fable 5 sits at the top of [CursorBench](https://cursor.com/cursorbench), Grok Build's benchmark for real-world coding work, alongside Opus 5. It costs about twice as much as Claude Opus 5, so it's a strong fit for your team's most complex agentic work when you can opt in to Anthropic data retention.

## Enabling Fable 5

Fable 5 has new privacy considerations because of how Anthropic handles data retention for these models. If Privacy Mode is enabled for your account, team, or organization, you will need to approve Fable 5's Data Retention Policy in the Grok Dashboard before you can use the model. You can view the policy in the [Grok Dashboard](https://grok.com/dashboard/?settings=privacy\&openModelConsent=claude-fable-5).

For Teams accounts, approving the model policy applies to the entire Team.

For Enterprise accounts, model availability is approved at the Organization level but continues to be controlled at the team and group level in the [Model Access controls](/build/agents-window/enterprise/model-and-integration-management#model-access-control).

To enable Fable 5, approve it in [My settings](https://grok.com/dashboard/?settings=privacy\&openModelConsent=claude-fable-5) for your account, [Workspace settings](https://grok.com/dashboard/workspace-settings?openModelConsent=claude-fable-5) for a team, or [Organization settings](https://grok.com/dashboard/organization/settings?openModelConsent=claude-fable-5) for an organization.

## Strengths

* Highest capability in Grok Build. Fable 5 tops CursorBench and handles the most complex, multi-step problems.
* Built for long-running, asynchronous work. It holds intent across long sessions and drives tasks to completion with fewer check-ins.
* Deep reasoning. A thinking variant is available for problems that reward extra deliberation.

## Data retention

Anthropic's policy for Fable models is described in detail [here](https://privacy.claude.com/en/articles/15425996-data-retention-practices-for-covered-models) and as follows:

* Retained customer data is being deleted after 30 days, automatically and permanently, unless subject to a safety investigation or legal hold
* Retained customer data is not readable by any person by default
* Retained enterprise data is not being used to train Claude
* Retained customer data is not being shared with other customers

Enabling and using Fable 5 does not change your Privacy Mode settings or Grok Build's own retention of your data.

Because of how Fable 5 handles data, it is off by default in every Team that has Grok Build [Privacy Mode](/build/agents-window/enterprise/privacy-and-data-governance) enabled and for every Enterprise customer, regardless of Privacy Mode settings.

Fable 5 is on by default for every individual customer or Team account for which Privacy Mode is disabled.

For customers on the Enterprise plan or with Privacy Mode enabled, it requires explicit opt-in and the model won't be available until an admin explicitly enables it. Here's what to know before enabling it:

* **Data retention.** When Fable 5 is used, regardless of your Grok Build [Privacy Mode](/build/agents-window/enterprise/privacy-and-data-governance) settings, Anthropic stores agent input and output data to support automated and human harm-prevention processes. This data is not used to train or improve Anthropic's models or products.
* **Opt-in is team-wide.** Enabling Fable 5 requires opting in to Anthropic's data retention terms, and this applies to your entire team. Enterprise admins can restrict which user groups are able to use the model with [model access control](/build/agents-window/enterprise/model-and-integration-management#model-access-control).

## Automatic fallback to Opus

Fable 5 runs with tight security guardrails. When a request trips one of those guardrails, Grok Build routes it to Claude Opus automatically so your work continues without an error. You don't need to retry or switch models yourself.

## Tools

Fable 5 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Fable 5 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Fable 5 (Anthropic): input $10/M, cache write $12.5/M, cache read $1/M, output $50/M

Fable 5 costs about twice as much as Claude Opus 5, at $10 per million input tokens and $50 per million output tokens.

Fable 5 supports a thinking variant for deeper reasoning. Grok Build recommends the high thinking variant for the strongest results.


#### Models

# Claude Haiku 5.5

* Model ID: claude-haiku-5-5

* Context window: 300k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: low

* Intelligence: high

Claude Haiku 5.5 is the fastest model in Anthropic's Claude 5.5 family and the successor to [Claude 4.5 Haiku](/build/agents-window/models/claude-4-5-haiku). It scores 48.4% on [CursorBench](https://cursor.com/cursorbench) at max effort, on the same cost-performance curve as [Sonnet 5.5](/build/agents-window/models/claude-sonnet-5-5) and [Opus 5.5](/build/agents-window/models/claude-opus-5-5), at a tenth of Haiku 4.5's per-token price for requests up to 100k input tokens. Add it to the model picker from **Grok Build Settings > Models**.

## Strengths

* Low cost for high-volume work. Requests up to 100k input tokens bill at $0.10/M input and $0.50/M output.
* The first Haiku with effort levels. With thinking on, its CursorBench score climbs from 30.9% at low effort to 48.4% at max.
* Thinking can be turned off at low, medium, and high effort for faster, cheaper responses.
* Supports context windows up to 1M tokens.

## Limitations

* Requests above 100k input tokens bill at 5x the standard rates. Long agent sessions with large contexts cost more per token once they cross that line.
* [Sonnet 5.5](/build/agents-window/models/claude-sonnet-5-5) and [Opus 5.5](/build/agents-window/models/claude-opus-5-5) score higher on CursorBench for harder tasks.
* Turning thinking off lowers quality. On CursorBench it scores 22.1% to 26.2% with thinking off, compared with 30.9% to 42.3% with thinking on at the same effort levels.

## Tools

Haiku 5.5 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Haiku 5.5 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Haiku 5.5 (Anthropic): input $0.1/M, cache write $0.125/M, cache read $0.01/M, output $0.5/M

* Claude Haiku 5.5 (Long Context (>100k)) (Anthropic): input $0.5/M, cache write $0.625/M, cache read $0.05/M, output $2.5/M

Requests up to 100k input tokens bill at $0.10/M input and $0.50/M output. Prompt-cache writes are $0.125/M and cache reads are $0.01/M.

Requests above 100k input tokens (long context) bill at 5x those rates: $0.50/M input, $0.625/M cache write, $0.05/M cache read, and $2.50/M output.

A thinking variant is available for deeper reasoning.


#### Models

# Claude Opus 4.8

* Model ID: claude-opus-4-8

* Context window: 300k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Claude Opus 5.5](/build/agents-window/models/claude-opus-5-5). It is Anthropic's latest Opus release with stronger agentic coding and long-horizon reasoning at a lower price.

Claude Opus 4.8 is Anthropic's previous Opus model and a meaningful jump over Opus 4.7 on [CursorBench](https://cursor.com/blog/cursorbench). It excels at autonomous, multi-step work: it holds intent across long sessions, self-corrects when it hits friction, and writes production-ready code without hand-holding. Grok Build recommends the high thinking variant for the best results.

## Strengths

* Autonomous and self-directed. Opus 4.8 drives multi-step tasks to completion without losing track of the goal, even across large codebases and long conversations.
* Creative reasoning. It approaches problems from unexpected angles, explores alternative solutions, and produces more inventive code than its predecessor.
* Strong at planning. It maps out work before executing, catches edge cases early, and builds coherent architectures across many files.
* Reliable tool use. It calls tools purposefully, chains tool results into follow-up actions, and adapts when tool output surprises it.

## Limitations

* Most expensive model. Consumes usage limits faster than alternatives.
* Can over-elaborate in long sessions where brevity matters more than depth.

## Tools

Opus 4.8 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Opus 4.8 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Opus 4.8 (Anthropic): input $5/M, cache write $6.25/M, cache read $0.5/M, output $25/M

* Claude Opus 4.8 (Fast Mode) (Anthropic): input $10/M, cache write $12.5/M, cache read $1/M, output $50/M

A **Fast mode** tier (`claude-opus-4-8-fast`) is available for roughly 2.5x faster output. On legacy request-based plans, it requires Max Mode. It bills at $10/M input and $50/M output tokens, 3x lower than Opus 4.7 fast mode. Use it selectively for time-sensitive or critical work.

All Opus 4.8 prompts bill at the base per-token rates in the table above, including when context goes above 300k. There is no separate long-context multiplier for Opus 4.8. Context windows up to 1M tokens use the same rates.

Opus 4.8 supports a thinking variant for deeper reasoning. Grok Build recommends using the high thinking variant for the strongest results.


#### Models

# Claude Opus 5.5

* Model ID: claude-opus-5-5

* Context window: 300k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

Claude Opus 5.5 is Anthropic's latest Opus model and replaces [Opus 5](/build/agents-window/models/claude-opus-5). It sets a new high score on [CursorBench](https://cursor.com/cursorbench), ahead of Fable 5.1, and costs 20% less than Opus 5 per token. Grok Build recommends the high thinking variant for the best results.

## Strengths

* Highest CursorBench score of any model in Grok Build at launch, at standard Opus pricing rather than Fable pricing.
* Clearer communication than earlier Opus models. It explains what it did and why without over-elaborating, which makes long agent sessions easier to follow.
* Strong at front-end and UI work. Early testers used it to design and build complete interfaces from scratch.
* Works well as a coordinator for [subagents](/build/agents-window/subagents). It delegates cleanly and keeps the parent task on track across long runs.
* Zero Data Retention compatible. Like earlier Opus models, and unlike Fable 5.1, Opus 5.5 has no data-retention requirements for general access. Teams using ZDR with Opus today can keep that setup with Opus 5.5.

## Limitations

* Still an Opus-tier price. It uses prepaid credit (or the Other Models pool on legacy plans) faster than [Sonnet 5.5](/build/agents-window/models/claude-sonnet-5-5) or Composer.

## Tools

Opus 5.5 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Opus 5.5 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Opus 5.5 (Anthropic): input $4/M, cache write $5/M, cache read $0.2/M, output $20/M

* Claude Opus 5.5 (Fast Mode) (Anthropic): input $8/M, cache write $10/M, cache read $0.4/M, output $40/M

Opus 5.5 bills at $4 per million input tokens and $20 per million output tokens, down from $5 and $25 for Opus 5. Prompt-cache reads are $0.20 per million tokens (0.05x the input rate), down from 0.10x on Opus 5.

A **Fast mode** tier (`claude-opus-5-5-fast`) is available at launch for higher-priority output. On legacy request-based plans, it requires Max Mode. It bills at $8/M input and $40/M output tokens. Use it selectively for time-sensitive or critical work.

Global endpoints use the rates above. Regional and US-only endpoints are priced 10% higher, at $4.40/M input and $22/M output tokens. See [Privacy and Data Governance](/build/agents-window/enterprise/privacy-and-data-governance) for data residency details.

All Opus 5.5 prompts bill at the base per-token rates in the table above, including when context goes above 300k. There is no separate long-context multiplier for Opus 5.5. Context windows up to 1M tokens use the same rates.

Opus 5.5 supports a thinking variant for deeper reasoning. Grok Build recommends using the high thinking variant for the strongest results.


#### Models

# Claude Opus 5

* Model ID: claude-opus-5

* Context window: 300k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Claude Opus 5.5](/build/agents-window/models/claude-opus-5-5). It replaces Opus 5 with a higher CursorBench score at 20% lower input and output rates.

Claude Opus 5 is Anthropic's previous Opus model and replaces Opus 4.8. It is a step-change over Opus 4.8 on agentic coding, professional knowledge work, and long-horizon reasoning, and it lands on par with Fable 5 on [CursorBench](https://cursor.com/cursorbench) at Opus pricing. Grok Build recommends the high thinking variant for the best results.

## Strengths

* Stronger than Opus 4.8 on thoroughness, carefulness, and intent understanding. It holds the goal across long sessions and finishes multi-step work with less hand-holding.
* Competitive with Fable 5 on hard coding work, often finishing tasks faster end-to-end while charging standard Opus rates.
* Strong at planning and tool use. It maps work before executing, chains tool results into follow-up actions, and adapts when tool output surprises it.
* Zero Data Retention compatible. Unlike Fable 5 and Fable 5.1, Opus 5 does not require Anthropic data-retention opt-in.

## Limitations

* Costs more than [Opus 5.5](/build/agents-window/models/claude-opus-5-5) per token ($5/$25 vs $4/$20) while scoring lower on CursorBench.
* Same per-token price as Opus 4.8, so it still uses prepaid credit (or the Other Models pool on legacy plans) faster than Sonnet or Composer.
* Can over-elaborate in long sessions where brevity matters more than depth.

## Tools

Opus 5 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Opus 5 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Opus 5 (Anthropic): input $5/M, cache write $6.25/M, cache read $0.5/M, output $25/M

* Claude Opus 5 (Fast Mode) (Anthropic): input $10/M, cache write $12.5/M, cache read $1/M, output $50/M

A **Fast mode** tier (`claude-opus-5-fast`) is available at launch for higher-priority output. On legacy request-based plans, it requires Max Mode. It bills at $10/M input and $50/M output tokens. Use it selectively for time-sensitive or critical work.

All Opus 5 prompts bill at the base per-token rates in the table above, including when context goes above 300k. There is no separate long-context multiplier for Opus 5. Context windows up to 1M tokens use the same rates.

Opus 5 supports a thinking variant for deeper reasoning. Grok Build recommends using the high thinking variant for the strongest results.


#### Models

# Claude Sonnet 5.5

* Model ID: claude-sonnet-5-5

* Context window: 200k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: medium

* Intelligence: frontier

Claude Sonnet 5.5 is Anthropic's latest medium-tier model and the successor to [Sonnet 5](/build/agents-window/models/claude-sonnet-5). It scores 55.5% on [CursorBench](https://cursor.com/cursorbench) at max effort, second only to [Opus 5.5](/build/agents-window/models/claude-opus-5-5). It keeps Sonnet 5's input and output rates and halves the cache-read rate. Add it to the model picker from **Grok Build Settings > Models**.

## Strengths

* Frontier-level CursorBench results at Sonnet pricing. It sits on the same cost-performance frontier as Opus 5.5.
* Scales with effort. Its score climbs from 35.8% at low effort to 55.5% at max, so you can trade tokens for quality on harder tasks.
* Supports thinking mode and context windows up to 1M tokens.

## Limitations

* For peak quality on the hardest tasks, [Opus 5.5](/build/agents-window/models/claude-opus-5-5) remains the stronger choice.
* Higher effort levels use many more tokens. On CursorBench, max effort costs about 6x more per task than the default high effort.

## Tools

Sonnet 5.5 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Sonnet 5.5 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Sonnet 5.5 (Anthropic): input $2/M, cache write $2.5/M, cache read $0.1/M, output $10/M

Sonnet 5.5 bills at $2 per million input tokens and $10 per million output tokens, the same as Sonnet 5. Prompt-cache reads are $0.10 per million tokens, half of Sonnet 5's $0.20.

Global endpoints use the rates above. US-only endpoints are priced 10% higher, at $2.20/M input and $11/M output tokens. See [Privacy and Data Governance](/build/agents-window/enterprise/privacy-and-data-governance) for data residency details.

All Sonnet 5.5 prompts bill at the base per-token rates in the table above, including when context goes above 200k. There is no separate long-context multiplier for Sonnet 5.5.

A thinking variant is available for deeper reasoning.


#### Models

# Claude Sonnet 5

* Model ID: claude-sonnet-5

* Context window: 200k

* Max context: 1M

* Provider: Anthropic

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: medium

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Claude Sonnet 5.5](/build/agents-window/models/claude-sonnet-5-5). It scores higher on CursorBench at the same input and output price, with cache reads at half the cost.

Claude Sonnet 5 is Anthropic's previous Sonnet model and replaces Sonnet 4.6. It pushes quality close to Opus while keeping Sonnet's lower per-token price. It supports thinking mode and context windows up to 1M tokens, making it a strong default for everyday coding when you want frontier reasoning without Opus pricing.

## Strengths

* Near-Opus quality. Sonnet 5 closes most of the gap to Opus 5 on real coding work while staying far cheaper per token.
* Strong reasoning. Thinking mode handles multi-step tasks, planning, and debugging with depth.
* Reliable tool use. It calls tools purposefully and chains results into follow-up actions.
* Same provider and style as Opus at a lower price point.

## Limitations

* For peak quality on the hardest tasks, [Opus 5.5](/build/agents-window/models/claude-opus-5-5) remains the stronger choice.
* The updated tokenizer maps the same input to more tokens, so token counts run higher than older Sonnet models.

## Tools

Sonnet 5 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Sonnet 5 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Claude Sonnet 5 (Anthropic): input $2/M, cache write $2.5/M, cache read $0.2/M, output $10/M

All Sonnet 5 prompts bill at the base per-token rates in the table above, including when context goes above 200k. There is no separate long-context multiplier for Sonnet 5.

A thinking variant is available for deeper reasoning.


#### Models

# Composer 2.5

* Model ID: composer-2.5

* Context window: 200k

* Max context: -

* Provider: SpaceXSI

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: low

* Intelligence: frontier

Composer 2.5 is Grok Build's own agentic model. It builds on [Composer 2](https://cursor.com/blog/composer-2) with stronger intelligence on long agentic tasks, better effort calibration, tool selection, intent understanding, and reliability.

## Strengths

* Strong on long-horizon tasks via [reinforcement learning](https://cursor.com/blog/real-time-rl-for-composer) on [long-horizon coding tasks](https://cursor.com/blog/self-driving-codebases).
* Default fast variant for interactive sessions; standard tier further optimized for cost per token.
* Tuned for tool use, file edits, and terminal operations inside Grok Build.

## Tools

Composer 2.5 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

A **faster variant** with the same intelligence is also available at $3/M input and $15/M output tokens. Fast is the default in the product and is priced lower than other fast models at similar speeds.

Composer 2.5 draws from the weekly pool of [included models](/build/agents-window/models-and-pricing#included-models) included with every paid plan, alongside Grok 4.7, Grok 4.6, and Grok 4.5. On [legacy plans](/build/agents-window/account/pricing/legacy-cursor-plans), it draws from the monthly included models pool. Additional usage beyond the pool is charged at the rates below. All prices are per million tokens.

* Composer 2.5 (SpaceXSI): input $0.5/M, cache write -, cache read $0.2/M, output $2.5/M

* Composer 2.5 (Fast) (SpaceXSI): input $3/M, cache write -, cache read $0.5/M, output $15/M


#### Models

# Gemini 3.1 Pro

* Model ID: gemini-3.1-pro

* Context window: 200k

* Max context: 1M

* Provider: Google

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: medium

* Intelligence: frontier

Gemini 3.1 Pro is Google's latest model. It processes images alongside code, making it strong for UI/UX work from design mockups. It supports context windows up to 1M tokens.

## Strengths

* Processes images alongside code. Strong for UI/UX coding from design mockups, frontend development, and visual code understanding.
* Up to 1M tokens of context for whole-codebase analysis.
* Strong capabilities at $2/1M input tokens.

## Tools

Gemini 3.1 Pro has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Gemini 3.1 Pro is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Gemini 3.1 Pro (Google): input $2/M, cache write -, cache read $0.2/M, output $12/M

When input exceeds 200k tokens (long context), input and output pricing increases. See the pricing table above for the long context rates.


#### Models

# Gemini 3.5 Flash Lite

* Model ID: gemini-3.5-flash-lite

* Context window: -

* Max context: -

* Provider: Google

* Capabilities: -

* Speed: fast

* Cost: low

* Intelligence: moderate

> [!NOTE]
>
> This model is used only by the [Auto-review](/build/agents-window/agent/security/run-modes#auto-review-model-requirements) classifier inside Grok Build. It isn't selectable as a chat or agent model.

Admins can allow or block Gemini 3.5 Flash Lite in [model access controls](/build/agents-window/enterprise/model-and-integration-management#model-access-control). Allowing it doesn't add it to the model picker for coding agents.

## Pricing

Gemini 3.5 Flash Lite usage is charged at the rates below. All prices are per million tokens.

* Gemini 3.5 Flash Lite (Google): input $0.3/M, cache write -, cache read $0.03/M, output $2.5/M


#### Models

# Gemini 3.8 Flash

* Model ID: gemini-3.8-flash

* Context window: 200k

* Max context: 1M

* Provider: Google

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: low

* Intelligence: high

> [!NOTE]
>
> Grok Build recommends using [Gemini 4 Hydrogen](/build/agents-window/models/gemini-4-hydrogen). It's Google's successor to Gemini 3.8 Flash.

Gemini 3.8 Flash is Google's previous speed-tier model. It pairs strong agentic coding performance with low per-token costs. Use it for high-throughput coding tasks that benefit from reasoning and a large context window.

## Strengths

* $0.75 per million input tokens and $3.75 per million output tokens.
* 90% discount on cached input tokens ($0.075/1M). Useful for repeated context such as large codebases.
* 1M token context window. Fits substantial portions of a repository in a single request.
* Three effort levels: high (the default), medium, and low. Drop to medium or low for faster responses on simpler tasks.

## Tools

Gemini 3.8 Flash has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Gemini 3.8 Flash is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Gemini 3.8 Flash (Google): input $0.75/M, cache write -, cache read $0.075/M, output $3.75/M


#### Models

# Gemini 3 Flash

* Model ID: gemini-3-flash

* Context window: 200k

* Max context: 1M

* Provider: Google

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: low

* Intelligence: moderate

Gemini 3 Flash is Google's speed-optimized model. At $0.50 per million input tokens, it's one of the cheapest options available. Use it for simple coding tasks, quick edits, and executing plans written by a more capable model.

## Strengths

* One of the fastest models. Optimized for low-latency responses. Good for simple edits, quick tasks, and subagent work where speed is critical.
* $0.50/1M input tokens. One of the most affordable options. Strong for cost-constrained workflows.
* Supports reasoning mode for tasks that need it, while keeping costs low.

## Tools

Gemini 3 Flash has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Gemini 3 Flash is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Gemini 3 Flash (Google): input $0.5/M, cache write -, cache read $0.05/M, output $3/M


#### Models

# Gemini 4 Argon

* Model ID: gemini-4-argon

* Context window: 200k

* Max context: 1M

* Provider: Google

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: medium

* Intelligence: frontier

Gemini 4 Argon is Google's frontier Gemini model. Use it for complex, multi-step coding work that benefits from deeper reasoning and a large context window.

## Effort levels

Gemini 4 Argon supports four effort levels: high, medium (the default), low, and minimal. Raise it to high for harder tasks, or drop to low or minimal for faster responses on simpler ones.

## Tools

Gemini 4 Argon has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Gemini 4 Argon is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Gemini 4 Argon (Google): input $2/M, cache write -, cache read $0.1/M, output $10/M


#### Models

# Gemini 4 Carbon

* Model ID: gemini-4-carbon

* Context window: 200k

* Max context: 1M

* Provider: Google

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

Gemini 4 Carbon is Google's most capable Gemini model. Use it for complex software engineering, long agentic coding tasks, and document-heavy work. For faster, lower-cost everyday work, use [Gemini 4 Hydrogen](/build/agents-window/models/gemini-4-hydrogen).

## Strengths

* Clear, plain explanations: it describes its changes and reasoning directly, without padding.

## Effort levels

Gemini 4 Carbon supports three effort levels: high, medium (the default), and low. Raise it to high for the hardest tasks, or drop to low for faster responses on simpler ones.

## Tools

Gemini 4 Carbon has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Gemini 4 Carbon is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Gemini 4 Carbon (Google): input $2/M, cache write -, cache read $0.1/M, output $10/M

These are Google's introductory rates, available through November 30, 2026. From December 1, 2026, Gemini 4 Carbon is billed at $4 input, $0.20 cache read, and $20 output per million tokens.


#### Models

# Gemini 4 Hydrogen

* Model ID: gemini-4-hydrogen

* Context window: 200k

* Max context: 1M

* Provider: Google

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: medium

* Intelligence: high

Gemini 4 Hydrogen is Google's fast, cost-efficient Gemini model and the successor to [Gemini 3.8 Flash](/build/agents-window/models/gemini-3-8-flash). Use it for everyday agentic coding and tool-heavy work. For the hardest tasks, use [Gemini 4 Carbon](/build/agents-window/models/gemini-4-carbon).

## Effort levels

Gemini 4 Hydrogen supports four effort levels: xhigh, high (the default), medium, and low. Keep it on high for agentic coding. Quality drops noticeably at medium and low, so use those only for simple, latency-sensitive tasks. Raise it to xhigh for hard debugging and reasoning, at the cost of more thinking tokens and slower responses.

## Tools

Gemini 4 Hydrogen has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Gemini 4 Hydrogen is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Gemini 4 Hydrogen (Google): input $1.5/M, cache write -, cache read $0.075/M, output $7.5/M


#### Models

# Gemini 4 Neon

* Model ID: gemini-4-neon

* Context window: 200k

* Max context: 1M

* Provider: Google

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: high

* Intelligence: high

Gemini 4 Neon is Google's Gemini model for agentic coding and the successor to [Gemini 4 Hydrogen](/build/agents-window/models/gemini-4-hydrogen). Use it for everyday agentic coding and tool-heavy work. For the hardest tasks, use [Gemini 4 Carbon](/build/agents-window/models/gemini-4-carbon).

## Tools

Gemini 4 Neon has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Gemini 4 Neon is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Gemini 4 Neon (Google): input $3/M, cache write -, cache read $0.15/M, output $15/M


#### Models

# Gemini Helium

* Model ID: gemini-helium

* Context window: 300k

* Max context: 1M

* Provider: Google


#### Models

# GLM 5.3 Flash

* Model ID: glm-5.3-flash

* Context window: 1M

* Max context: -

* Provider: Z.ai

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: low

* Intelligence: moderate

GLM 5.3 Flash is the smaller, faster member of Z.ai's GLM 5.3 family. It supports image inputs, a 1M-token context window, and three reasoning levels (Low, High, and Max), with High as the default. Add it to the model picker from **Grok Build Settings > Models**. For higher quality on harder tasks, use [GLM 5.3](/build/agents-window/models/glm-5-3).

## Tools

GLM 5.3 Flash has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Hosting

GLM 5.3 Flash is an open-weight model from Z.ai. Grok Build serves it through its inference partners. Learn more about [where models are hosted](/build/agents-window/models-and-pricing#faq) or see the full list of [sub-processors](https://trust.cursor.com/subprocessors).

## Pricing

GLM 5.3 Flash is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* GLM 5.3 Flash (Z.ai): input $0.15/M, cache write -, cache read $0.029/M, output $0.5/M

Pricing is flat across the full context window, with no long-context surcharge and no separate cache-write fee.


#### Models

# GLM 5.3

* Model ID: glm-5.3

* Context window: 1M

* Max context: -

* Provider: Z.ai

* Capabilities: agent, thinking

* Speed: medium

* Cost: low

* Intelligence: high

GLM 5.3 is Z.ai's latest open-weight coding model and the successor to [GLM 5.2](/build/agents-window/models-and-pricing#older-models). It supports a 1M-token context window and three reasoning levels (Low, High, and Max), with High as the default. Add it to the model picker from **Grok Build Settings > Models**. For a faster, lower-cost option from the same family, see [GLM 5.3 Flash](/build/agents-window/models/glm-5-3-flash).

## Tools

GLM 5.3 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Hosting

GLM 5.3 is an open-weight model from Z.ai. Grok Build serves it through its inference partners. Learn more about [where models are hosted](/build/agents-window/models-and-pricing#faq) or see the full list of [sub-processors](https://trust.cursor.com/subprocessors).

## Pricing

GLM 5.3 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* GLM 5.3 (Z.ai): input $1.4/M, cache write -, cache read $0.26/M, output $4.4/M

GLM 5.3 bills at the same per-token rates as GLM 5.2. Pricing is flat across the full context window, with no long-context surcharge and no separate cache-write fee.


#### Models

# Grok 4.5

* Model ID: grok-4.5

* Context window: 256k

* Max context: -

* Provider: SpaceXSI

* Capabilities: agent, thinking

* Speed: medium

* Cost: medium

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Grok 4.7](/build/agents-window/models/grok-4-7) for stronger self-verification and longer-running work. Grok 4.5 remains available.

Grok 4.5 is a joint model from SpaceXSI for long-running tasks across software engineering and knowledge work. It combines the Grok base with continued training on trillions of tokens of Grok Build data and reinforcement learning on difficult, realistic problems.

## Strengths

* Handles long-running tasks that require using tools, checking results, recovering from mistakes, and adjusting its approach.
* Applies broad knowledge to software engineering, data science, finance, research, legal work, and other computer-based tasks.
* Solves multistep tasks in under half the steps of comparable frontier models.

## Effort levels

Grok 4.5 supports three effort levels: high (the default), medium, and low. Higher effort gives the model more time to think through difficult tasks. Use high for the hardest work; drop to medium or low when you want faster, cheaper responses on simpler tasks.

On Plus and on the legacy [Start plan](/build/agents-window/account/pricing/legacy-cursor-plans#start-india-only) (India only), Grok 4.5 is fixed at medium effort in non-fast mode. Effort switching and Fast mode are available on Premium and higher, and on the legacy Pro, Pro+, and Ultra plans.

## Tools

Grok 4.5 has access to all agent tools in the Agents Window, including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Grok 4.5 draws from the weekly pool of [included models](/build/agents-window/models-and-pricing#included-models) included with every paid plan, alongside Grok 4.7, Grok 4.6, and Composer 2.5. On [legacy plans](/build/agents-window/account/pricing/legacy-cursor-plans), it draws from the monthly included models pool.

Additional usage beyond the pool at standard speed is priced at $2/M input tokens and $6/M output tokens. The Fast variant is priced at $4/M input tokens and $18/M output tokens. All prices are per million tokens.

* Grok 4.5 (SpaceXSI): input $2/M, cache write -, cache read $0.5/M, output $6/M

* Grok 4.5 (Fast) (SpaceXSI): input $4/M, cache write -, cache read $1/M, output $18/M


#### Models

# Grok 4.6

* Model ID: grok-4.6

* Context window: 256k

* Max context: -

* Provider: SpaceXSI

* Capabilities: agent, thinking

* Speed: medium

* Cost: medium

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Grok 4.7](/build/agents-window/models/grok-4-7) for stronger self-verification and longer-running work. Grok 4.6 remains available.

Grok 4.6 is a frontier model from SpaceXSI for complex coding and knowledge work. It builds on Grok 4.5 with improved instruction following and long-horizon agentic work.

## Strengths

* Handles long-running tasks that require using tools, checking results, and adjusting its approach.
* Works across code, documents, spreadsheets, and PDFs.
* Follows detailed instructions more reliably than Grok 4.5.

## Effort levels

Grok 4.6 supports four effort levels: xhigh, high (default), medium, and low. Higher effort gives the model more time to work through difficult tasks.

Fast is the default speed tier on Premium and higher, and on the legacy Pro, Pro+, and Ultra plans. On Plus and on the legacy [Start plan](/build/agents-window/account/pricing/legacy-cursor-plans#start-india-only) (India only), Grok 4.6 is fixed at medium effort at standard speed.

## Tools

Grok 4.6 has access to all agent tools in the Agents Window, including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Grok 4.6 draws from the weekly pool of [included models](/build/agents-window/models-and-pricing#included-models) included with every paid plan, alongside Grok 4.7, Grok 4.5, and Composer 2.5. On [legacy plans](/build/agents-window/account/pricing/legacy-cursor-plans), it draws from the monthly included models pool.

Additional usage beyond the pool at standard speed is priced at $2/M input tokens, $0.50/M cached input tokens, and $6/M output tokens. The Fast variant is priced at $4/M input tokens, $1/M cached input tokens, and $12/M output tokens. All prices are per million tokens.

* Grok 4.6 (SpaceXSI): input $2/M, cache write -, cache read $0.5/M, output $6/M

* Grok 4.6 (Fast) (SpaceXSI): input $4/M, cache write -, cache read $1/M, output $12/M


#### Models

# Grok 4.7

* Model ID: grok-4.7

* Context window: 256k

* Max context: 500k

* Provider: SpaceXSI

* Capabilities: agent, thinking

* Speed: medium

* Cost: medium

* Intelligence: frontier

Grok 4.7 is a frontier model from SpaceXSI for coding and knowledge work. It builds on Grok 4.6 with a larger base, longer training on harder multi-hour tasks, and stronger self-verification.

## Strengths

* Stays with difficult, long-running work and checks its own results more carefully than Grok 4.6.
* Manages longer context more reliably, with a 256k standard window and 500k long context.
* Stronger on complex coding and multi-hour knowledge work.

## Effort levels

Grok 4.7 supports four effort levels: xhigh, high (default), medium, and low. Higher effort gives the model more time to work through difficult tasks. Effort levels are more separated than in Grok 4.6, so harder tasks spend more time thinking.

Fast is the default speed tier on Premium and higher, and on the legacy Pro, Pro+, and Ultra plans. On Plus and on the legacy [Start plan](/build/agents-window/account/pricing/legacy-cursor-plans#start-india-only) (India only), Grok 4.7 is fixed at medium effort at standard speed.

## Tools

Grok 4.7 has access to all agent tools in the Agents Window, including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Grok 4.7 draws from the weekly pool of [included models](/build/agents-window/models-and-pricing#included-models) included with every paid plan, alongside Grok 4.6, Grok 4.5, and Composer 2.5. On [legacy plans](/build/agents-window/account/pricing/legacy-cursor-plans), it draws from the monthly included models pool.

Additional usage beyond the pool at standard speed is priced at $2/M input tokens, $0.50/M cached input tokens, and $6/M output tokens. Fast is $4/M input, $1/M cached, and $12/M output. When input exceeds  tokens, standard requests bill at 2x those rates and Fast requests bill at 3x the standard rates, up to a 500k context window. Long-context billing uses the input length only: if input is at or below  tokens, the full request uses the standard or Fast rates. All prices are per million tokens. The Grok API bills long context from 200k tokens instead; see [API pricing](/developers/pricing).

* Grok 4.7 (SpaceXSI): input $2/M, cache write -, cache read $0.5/M, output $6/M

* Grok 4.7 (Fast) (SpaceXSI): input $4/M, cache write -, cache read $1/M, output $12/M

* Grok 4.7 500k (SpaceXSI): input $4/M, cache write -, cache read $1/M, output $12/M

* Grok 4.7 500k (Fast) (SpaceXSI): input $6/M, cache write -, cache read $1.5/M, output $18/M


#### Models

# Muse Ember 1.1

* Model ID: muse-ember-1.1

* Context window: 300k

* Max context: 1M

* Provider: Meta

* Capabilities: agent, thinking, images

* Speed: fast

* Cost: low

* Intelligence: high

Muse Ember 1.1 is Meta's fast, low-cost model for everyday coding and agentic subtasks.

## Pricing

* Muse Ember 1.1 (Meta): input free, cache write -, cache read free, output free

Prompts bill at the base per-token rates, including in Max Mode above 300k tokens, with no long-context multiplier and no cache-write charge.


#### Models

# Muse Spark 1.3

* Model ID: muse-spark-1.3

* Context window: 300k

* Max context: 1M

* Provider: Meta

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: low

* Intelligence: frontier

> [!NOTE]
>
> Grok Build recommends using [Muse Wonder](/build/agents-window/models/muse-wonder). It's Meta's latest flagship model.

> [!NOTE]
>
> Meta is a new model provider in Grok Build. Teams and Enterprise admins who
> configured [model access](/build/agents-window/enterprise/model-and-integration-management#model-access-control)
> before Meta was available need to enable the Meta provider before Muse Spark
> 1.3 appears for their members.

Muse Spark 1.3 is Meta's previous flagship model and the first Meta model available in Grok Build. It is built for agentic coding: long tool-use chains, multi-step debugging, and large-repository work.

## Strengths

* Six effort levels: minimal, low, medium, high (the default), extra high, and max. Higher efforts spend more reasoning tokens per step and score higher on [CursorBench](https://cursor.com/cursorbench); drop to low or minimal for faster, cheaper responses on simpler tasks.
* 300k token context window, or 1M in Max Mode at the same per-token rates.
* Low per-token price for a flagship model: $1.25 per million input tokens and $4.25 per million output tokens.

## Tools

Muse Spark 1.3 has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Muse Spark 1.3 is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Muse Spark 1.3 (Meta): input $1.25/M, cache write -, cache read $0.15/M, output $4.25/M

Prompts bill at the base per-token rates above, including in Max Mode above 300k tokens. Cached input is billed at $0.15 per million tokens; there is no long-context multiplier and no cache-write charge.

## Data retention

Muse Spark 1.3 runs under Grok Build's standard provider terms. See Meta's [zero data retention policy](https://dev.meta.ai/help/policies-and-privacy/zero-data-retention) and Grok Build's [data use overview](https://cursor.com/data-use).


#### Models

# Muse Wonder

* Model ID: muse-wonder-1.0

* Context window: 300k

* Max context: 1M

* Provider: Meta

* Capabilities: agent, thinking, images

* Speed: medium

* Cost: high

* Intelligence: frontier

> [!NOTE]
>
> Teams and Enterprise admins who configured
> [model access](/build/agents-window/enterprise/model-and-integration-management#model-access-control)
> before Meta was available need to enable the Meta provider before Muse
> Wonder appears for their members.

Muse Wonder is Meta's flagship model and the successor to [Muse Spark 1.3](/build/agents-window/models/muse-spark-1-3) in Grok Build. It is built for agentic coding: long tool-use chains, multi-step debugging, and large-repository work.

## Strengths

* Six effort levels: minimal, low, medium, high (the default), extra high, and max. Higher efforts spend more reasoning tokens per step and score higher on [CursorBench](https://cursor.com/cursorbench); drop to low or minimal for faster, cheaper responses on simpler tasks.
* 300k token context window, or 1M in Max Mode at the same per-token rates.
* Image input, including screenshots returned by tools.

## Tools

Muse Wonder has access to all agent tools in the Agents Window including:

* Search files and folders: Find files by name, read directory structures, and grep for patterns.

* Web: Generate search queries and fetch results from the web.

* Read files: Read file contents, including images for vision-capable models.

* Edit files: Suggest edits and apply them automatically.

* Run shell commands: Execute terminal commands and monitor output.

* Browser: Control a browser to take screenshots, test applications, and verify visual changes.

* Image generation: Generate images from text descriptions or reference images.

* Ask questions: Ask clarifying questions while continuing to work in the background.

* Fetch rules: Retrieve rules based on type and description.

Learn more about [how tools work](/build/agents-window/agent/overview#tools) and [tool calling fundamentals](/build/agents-window/learn/tool-calling).

## Pricing

Muse Wonder is a third-party model, so it isn't part of the usage included with your [plan](/build/agents-window/models-and-pricing#third-party-models). On The X Subscription it's billed at the rates below from your prepaid credit. On legacy plans it draws from the **Other Models** pool. All prices are per million tokens.

* Muse Wonder (Meta): input $4/M, cache write -, cache read $0.2/M, output $20/M

Prompts bill at the base per-token rates above, including in Max Mode above 300k tokens. Cached input is billed at $0.20 per million tokens; there is no long-context multiplier and no cache-write charge.

## Data retention

Muse Wonder runs under Grok Build's standard provider terms. See Meta's [zero data retention policy](https://dev.meta.ai/help/policies-and-privacy/zero-data-retention) and Grok Build's [data use overview](https://cursor.com/data-use).


# GPT-6.1 Sol
* Context window: 272k
* Max context: 1M


# GPT-6.1 Terra
* Context window: 272k
* Max context: 1M


# GPT-6.2 Astra
* Context window: 272k
* Max context: 1M


# GPT-6.3 Astra
* Context window: 272k
* Max context: 1M


# GPT-6.2 Sol
* Context window: 272k
* Max context: 1M


# GPT-6 Astra
* Context window: 272k
* Max context: 1M


# GPT-6 Luna
* Context window: 272k
* Max context: 1M


# GPT-6 Sol
* Context window: 272k
* Max context: 1M

#### Models

# Amazon Ergo

* Model ID: aws-bedrock-ergo-1-0

* Context window: 300k

* Max context: 1M

#### Models

# Claude Opus 5.6

* Model ID: claude-opus-5-6

* Context window: 300k

* Max context: 1M

#### Models

# Claude Sonnet 5.6

* Model ID: claude-sonnet-5-6

* Context window: 300k

* Max context: 1M
