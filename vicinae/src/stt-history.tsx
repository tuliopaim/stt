import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  getPreferenceValues,
  Icon,
  List,
  showToast,
  Toast,
} from "@vicinae/api";
import { existsSync } from "fs";
import { useEffect, useMemo, useState } from "react";
import {
  chart,
  clock,
  count,
  dayLabel,
  fullTime,
  plural,
  preview,
  seconds,
  shortDate,
  shortDay,
  span,
  speed,
  timeOfDay,
  waitColor,
} from "./format";
import {
  Entry,
  entryDate,
  groupByDate,
  historyPath,
  lastDays,
  loadHistory,
  removeEntry,
  stats,
  Stats,
  succeeded,
  wordCount,
} from "./history";

interface Preferences {
  stateDir: string;
  serverUrl: string;
  typingWpm: string;
}

type Filter = "all" | "clean" | "raw" | "failed";
type Server = "checking" | "up" | "down";

const ACCENT = "#7dd3c0";
const PAGE_SIZE = 100;

const OUTCOME: Record<Entry["outcome"], string> = {
  pasted: "Pasted",
  copied: "Copied, paste failed",
  "no-speech": "No speech detected",
  failed: "Transcription failed",
};

function matches(entry: Entry, filter: Filter, query: string): boolean {
  if (filter === "failed" && succeeded(entry)) return false;
  if ((filter === "clean" || filter === "raw") && (entry.mode !== filter || !succeeded(entry))) return false;
  if (!query) return true;
  const needle = query.toLowerCase();
  return [entry.text, entry.raw].some((text) => text?.toLowerCase().includes(needle));
}

/** Minutes typing would have taken, minus the time spent talking and waiting. */
function timeSaved(entries: Entry[], typingWpm: number): number {
  const ok = entries.filter(succeeded);
  const typingMs = (ok.reduce((sum, entry) => sum + wordCount(entry.text), 0) / typingWpm) * 60_000;
  const dictatingMs = ok.reduce((sum, entry) => sum + (entry.recordedMs ?? 0) + (entry.totalMs ?? 0), 0);
  return typingMs - dictatingMs;
}

/** Any HTTP answer means the server is up; it 404s on `/`. */
async function checkServer(url: string): Promise<Server> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return "up";
  } catch {
    return "down";
  }
}

function StatsDetail({
  summary,
  entries,
  typingWpm,
  markdown = "",
  facts = [],
}: {
  summary: Stats;
  entries: Entry[];
  typingWpm: number;
  markdown?: string;
  facts?: [string, string][];
}) {
  const saved = timeSaved(entries, typingWpm);
  const pace = summary.speechMs > 0 ? Math.round(summary.words / (summary.speechMs / 60_000)) : undefined;
  const headline = `# ${plural(summary.words, "word")}\n\n${plural(summary.delivered, "dictation")} · ${span(summary.speechMs)} of speech`;

  return (
    <List.Item.Detail
      markdown={`${headline}${markdown ? `\n\n${markdown}` : ""}`}
      metadata={
        <List.Item.Detail.Metadata>
          {facts.map(([title, text]) => (
            <List.Item.Detail.Metadata.Label key={title} title={title} text={text} />
          ))}
          {pace ? <List.Item.Detail.Metadata.Label title="Speaking pace" text={`${pace} wpm`} /> : null}
          <List.Item.Detail.Metadata.Label
            title="Time saved"
            text={saved > 0 ? `~${span(saved)} vs typing at ${typingWpm} wpm` : "none yet"}
          />
          <List.Item.Detail.Metadata.Separator />
          {summary.waitMedian !== undefined ? (
            <List.Item.Detail.Metadata.Label
              title="Wait after stop"
              text={`${seconds(summary.waitMedian)} median · ${seconds(summary.waitP90 ?? summary.waitMedian)} p90`}
            />
          ) : null}
          {summary.transcribeMedian !== undefined ? (
            <List.Item.Detail.Metadata.Label
              title="Transcription"
              text={`${seconds(summary.transcribeMedian)} median${summary.realtime ? ` · ${speed(summary.realtime)}` : ""}`}
            />
          ) : null}
          {summary.cleanupMedian !== undefined ? (
            <List.Item.Detail.Metadata.Label title="Cleanup" text={`${seconds(summary.cleanupMedian)} median`} />
          ) : null}
          <List.Item.Detail.Metadata.Separator />
          <List.Item.Detail.Metadata.Label
            title="Cleaned with pi"
            text={`${count(summary.cleaned)} of ${count(summary.delivered)}`}
          />
          {summary.cliFallbacks > 0 ? (
            <List.Item.Detail.Metadata.Label
              title="CLI fallbacks"
              text={`${count(summary.cliFallbacks)}, server was down`}
            />
          ) : null}
          {summary.failed > 0 ? (
            <List.Item.Detail.Metadata.Label title="Failed" text={plural(summary.failed, "recording")} />
          ) : null}
        </List.Item.Detail.Metadata>
      }
    />
  );
}

function EntryDetail({ entry }: { entry: Entry }) {
  const stages: [string, number | undefined][] = [
    ["Stop", entry.stopMs],
    [`Transcribe${entry.backend === "cli" ? " (CLI)" : ""}`, entry.transcribeMs],
    ["Cleanup", entry.cleanupMs],
    ["Paste", entry.deliverMs],
  ];
  const timeline = chart(
    stages
      .filter((stage): stage is [string, number] => stage[1] !== undefined)
      .map(([label, ms]) => ({ label, value: ms, text: seconds(ms) })),
  );

  const body = succeeded(entry) ? (entry.text ?? "") : `*${OUTCOME[entry.outcome]}*`;
  const before = entry.raw ? `\n\n---\n\n**Before cleanup**\n\n${entry.raw}` : "";
  const words = wordCount(entry.text);
  const pace = words > 0 && entry.recordedMs ? `${Math.round(words / (entry.recordedMs / 60_000))} wpm` : undefined;
  const realtime = entry.recordedMs && entry.transcribeMs ? speed(entry.recordedMs / entry.transcribeMs) : undefined;

  return (
    <List.Item.Detail
      markdown={`${body}${before}\n\n---\n\n${timeline}`}
      metadata={
        <List.Item.Detail.Metadata>
          <List.Item.Detail.Metadata.Label title="When" text={fullTime(entry.at)} />
          <List.Item.Detail.Metadata.TagList title="Result">
            <List.Item.Detail.Metadata.TagList.Item
              text={OUTCOME[entry.outcome]}
              color={succeeded(entry) ? Color.Green : Color.Red}
            />
            <List.Item.Detail.Metadata.TagList.Item
              text={entry.mode === "clean" ? "Cleaned" : "Raw"}
              color={entry.mode === "clean" ? Color.Purple : Color.SecondaryText}
            />
          </List.Item.Detail.Metadata.TagList>
          <List.Item.Detail.Metadata.Separator />
          {entry.recordedMs !== undefined ? (
            <List.Item.Detail.Metadata.Label title="Recording" text={clock(entry.recordedMs)} />
          ) : null}
          {words > 0 ? (
            <List.Item.Detail.Metadata.Label title="Words" text={[count(words), pace].filter(Boolean).join(" · ")} />
          ) : null}
          {entry.totalMs !== undefined ? (
            <List.Item.Detail.Metadata.Label title="Wait after stop" text={seconds(entry.totalMs)} />
          ) : null}
          {realtime ? <List.Item.Detail.Metadata.Label title="Speed" text={realtime} /> : null}
          {entry.cleanupModel ? (
            <List.Item.Detail.Metadata.Label title="Cleanup model" text={entry.cleanupModel} />
          ) : null}
          {entry.audioPath && existsSync(entry.audioPath) ? (
            <List.Item.Detail.Metadata.Label title="Audio" text={entry.audioPath} />
          ) : null}
        </List.Item.Detail.Metadata>
      }
    />
  );
}

export default function Command() {
  const preferences = getPreferenceValues<Preferences>();
  const typingWpm = Number(preferences.typingWpm) > 0 ? Number(preferences.typingWpm) : 40;
  const path = historyPath(preferences.stateDir);

  const [reloads, setReloads] = useState(0);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [server, setServer] = useState<Server>("checking");

  const entries = useMemo(() => loadHistory(path), [path, reloads]);
  const shown = useMemo(() => entries.filter((entry) => matches(entry, filter, query)), [entries, filter, query]);

  useEffect(() => {
    setServer("checking");
    checkServer(preferences.serverUrl).then(setServer);
  }, [preferences.serverUrl, reloads]);

  const reload = () => setReloads((value) => value + 1);
  const refresh = (
    <Action title="Refresh" icon={Icon.ArrowClockwise} shortcut={{ modifiers: ["cmd"], key: "r" }} onAction={reload} />
  );

  async function remove(entry: Entry) {
    const confirmed = await confirmAlert({
      title: "Delete this dictation?",
      message: "It is removed from history.db. This cannot be undone.",
      primaryAction: { title: "Delete", style: Alert.ActionStyle.Destructive },
    });
    if (!confirmed) return;
    try {
      removeEntry(path, entry.id);
    } catch (error) {
      await showToast({ style: Toast.Style.Failure, title: "Could not delete dictation", message: String(error) });
      return;
    }
    reload();
    await showToast({ style: Toast.Style.Success, title: "Dictation deleted" });
  }

  // Only depends on the file, so typing in the search bar doesn't recompute it.
  const { todayEntries, weekEntries, todayStats, weekStats, allStats, previousWeekWords, weekChart } = useMemo(() => {
    const fortnight = lastDays(entries, 14);
    const week = fortnight.slice(0, 7);
    const weekEntries = week.flatMap((day) => day.entries);
    const todayEntries = week[0].entries;
    const weekChart = chart(
      [...week].reverse().map((day) => {
        const words = stats(day.entries).words;
        return { label: shortDay(day.date), value: words, text: words > 0 ? plural(words, "word") : "—" };
      }),
    );
    return {
      todayEntries,
      weekEntries,
      todayStats: stats(todayEntries),
      weekStats: stats(weekEntries),
      allStats: stats(entries),
      previousWeekWords: stats(fortnight.slice(7).flatMap((day) => day.entries)).words,
      weekChart,
    };
  }, [entries]);

  const byDay = groupByDate(shown.slice(0, limit));

  const overviewActions = (
    <ActionPanel>
      {refresh}
      <Action.ShowInFinder title="Show History File" path={path} />
    </ActionPanel>
  );

  const serverAccessory: List.Item.Accessory =
    server === "up"
      ? { tag: { value: "Warm", color: Color.Green }, tooltip: preferences.serverUrl }
      : server === "down"
        ? { tag: { value: "Down", color: Color.Red }, tooltip: "Dictation falls back to the slower CLI" }
        : { text: { value: "Checking…", color: Color.SecondaryText } };

  return (
    <List
      navigationTitle="STT History"
      searchBarPlaceholder="Search transcripts"
      filtering={false}
      onSearchTextChange={(text) => {
        setQuery(text);
        setLimit(PAGE_SIZE);
      }}
      isShowingDetail={entries.length > 0}
      isLoading={server === "checking"}
      pagination={{ hasMore: shown.length > limit, onLoadMore: () => setLimit((value) => value + PAGE_SIZE) }}
      searchBarAccessory={
        <List.Dropdown
          tooltip="Filter dictations"
          storeValue
          onChange={(value) => {
            setFilter(value as Filter);
            setLimit(PAGE_SIZE);
          }}
        >
          <List.Dropdown.Item title="All" value="all" icon={Icon.BulletPoints} />
          <List.Dropdown.Item title="Cleaned" value="clean" icon={Icon.Wand} />
          <List.Dropdown.Item title="Raw" value="raw" icon={Icon.Microphone} />
          <List.Dropdown.Item title="Failed" value="failed" icon={Icon.Warning} />
        </List.Dropdown>
      }
    >
      {entries.length === 0 ? (
        <List.EmptyView
          icon={Icon.Microphone}
          title="No dictations yet"
          description={`Dictate with the STT hotkey and it will show up here. Reading ${path}`}
          actions={<ActionPanel>{refresh}</ActionPanel>}
        />
      ) : null}

      {entries.length > 0 && !query && filter === "all" ? (
        <List.Section title="Overview">
          <List.Item
            title="Today"
            icon={{ source: Icon.Clock, tintColor: ACCENT }}
            accessories={[{ text: { value: plural(todayStats.words, "word"), color: Color.PrimaryText } }]}
            detail={<StatsDetail summary={todayStats} entries={todayEntries} typingWpm={typingWpm} />}
            actions={overviewActions}
          />
          <List.Item
            title="Last 7 days"
            icon={{ source: Icon.Calendar, tintColor: ACCENT }}
            accessories={[{ text: { value: plural(weekStats.words, "word"), color: Color.PrimaryText } }]}
            detail={
              <StatsDetail
                summary={weekStats}
                entries={weekEntries}
                typingWpm={typingWpm}
                markdown={weekChart}
                facts={previousWeekWords > 0 ? [["Previous 7 days", plural(previousWeekWords, "word")]] : []}
              />
            }
            actions={overviewActions}
          />
          <List.Item
            title="All time"
            icon={{ source: Icon.BarChart, tintColor: ACCENT }}
            accessories={[{ text: { value: plural(allStats.words, "word"), color: Color.PrimaryText } }]}
            detail={
              <StatsDetail
                summary={allStats}
                entries={entries}
                typingWpm={typingWpm}
                facts={[["Since", shortDate(entryDate(entries[entries.length - 1]))]]}
              />
            }
            actions={overviewActions}
          />
          <List.Item
            title="Parakeet server"
            icon={{ source: Icon.Heartbeat, tintColor: ACCENT }}
            accessories={[serverAccessory]}
            detail={
              <List.Item.Detail
                markdown={
                  server === "down"
                    ? `# Down\n\nNothing answered at \`${preferences.serverUrl}\`. Dictation still works, but each one reloads the model through \`parakeet-cli\`.\n\nRun \`install.sh\` (macOS) or \`install-linux.sh\` to keep the server running.`
                    : `# ${server === "up" ? "Warm" : "Checking…"}\n\nThe model stays loaded at \`${preferences.serverUrl}\`, so transcription starts right away.`
                }
              />
            }
            actions={overviewActions}
          />
        </List.Section>
      ) : null}

      {[...byDay].map(([date, dayEntries]) => {
        const day = stats(dayEntries);
        return (
          <List.Section
            key={date}
            title={dayLabel(date)}
            subtitle={`${plural(day.count, "dictation")} · ${plural(day.words, "word")}`}
          >
            {dayEntries.map((entry) => (
              <List.Item
                key={entry.id}
                id={String(entry.id)}
                title={succeeded(entry) ? preview(entry.text ?? "") || "(empty)" : OUTCOME[entry.outcome]}
                icon={
                  !succeeded(entry)
                    ? { source: Icon.Warning, tintColor: Color.Red }
                    : entry.mode === "clean"
                      ? { source: Icon.Wand, tintColor: Color.Purple }
                      : { source: Icon.Microphone, tintColor: ACCENT }
                }
                accessories={[
                  ...(entry.totalMs !== undefined && succeeded(entry)
                    ? [
                        {
                          tag: { value: seconds(entry.totalMs), color: waitColor(entry.totalMs) },
                          tooltip: "Wait from pressing stop to the text arriving",
                        },
                      ]
                    : []),
                  {
                    text: { value: timeOfDay(entry.at), color: Color.SecondaryText },
                    tooltip: entry.recordedMs !== undefined ? `${clock(entry.recordedMs)} recording` : undefined,
                  },
                ]}
                detail={<EntryDetail entry={entry} />}
                actions={
                  <ActionPanel>
                    {entry.text ? <Action.CopyToClipboard title="Copy Text" content={entry.text} /> : null}
                    {entry.text ? (
                      <Action.Paste
                        title="Paste Text"
                        content={entry.text}
                        shortcut={{ modifiers: ["cmd"], key: "enter" }}
                      />
                    ) : null}
                    {entry.raw ? (
                      <Action.CopyToClipboard
                        title="Copy Text Before Cleanup"
                        content={entry.raw}
                        shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
                      />
                    ) : null}
                    {entry.audioPath && existsSync(entry.audioPath) ? (
                      <Action.ShowInFinder
                        title="Show Audio"
                        path={entry.audioPath}
                        shortcut={{ modifiers: ["cmd", "shift"], key: "f" }}
                      />
                    ) : null}
                    {refresh}
                    <Action
                      title="Delete from History"
                      icon={Icon.Trash}
                      style={Action.Style.Destructive}
                      shortcut={{ modifiers: ["ctrl"], key: "x" }}
                      onAction={() => remove(entry)}
                    />
                  </ActionPanel>
                }
              />
            ))}
          </List.Section>
        );
      })}
    </List>
  );
}
