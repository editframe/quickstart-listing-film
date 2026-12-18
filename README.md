# A listing film from walkthrough clips

Turn an agent's walkthrough clips of one home into a branded 16:9 listing film and a 9:16 teaser, planned by Gemini and rendered by one template.

[Walkthrough](GUIDE.md) · [Interactive guide](https://editframe.com/docs/guides/pipelines/listing-film)

## Quick start

Use Node.js 24 and npm. You need an Editframe organization with [Pipelines and LLM steps enabled](https://editframe.com/factory#contact). Hosted processing can incur charges.

```bash
git clone https://github.com/editframe/quickstart-listing-film.git
cd quickstart-listing-film
```

Set `EDITFRAME_TOKEN` in your terminal to the organization’s API key from the [Developers dashboard](https://editframe.com/resource/developers). Keep it out of browser code and Git.

Start Docker for FFmpeg. Run the [sample footage](examples/listing-film/sources.json) through [pipeline.json](examples/listing-film/pipeline.json). The source list includes credits and usage terms.

```bash
node examples/listing-film/start.mjs
```

Open `summary.json` in the printed directory. Each recording has its own `outputs/` folder and any downloaded renders in `media/`.

Check both aspect ratios. Replace the sample branding in [the template](examples/listing-film/templates/listing-film.html) for your own listing.

## Adapt with a coding agent

> Read GUIDE.md and the [Editframe pipeline skill](https://github.com/editframe/skills/tree/main/editframe-pipelines). Adapt this example to my inputs. Show me how to verify the result. Ask before uploading media or starting a paid run.
