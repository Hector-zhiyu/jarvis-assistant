import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct JarvisCompanionWidgets: WidgetBundle {
    var body: some Widget { JarvisCompanionWidget() }
}

struct JarvisCompanionWidget: Widget {
    private let aqua = Color(red: 0.55, green: 0.95, blue: 0.90)
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: JarvisCompanionAttributes.self) { context in
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    Image(systemName: context.state.phase == "本机待命" ? "waveform" : "mic.fill").foregroundStyle(aqua)
                    Text("JARVIS").font(.headline)
                    Spacer()
                    Text(context.isStale ? "请打开 App 检查" : context.state.phase).font(.subheadline).foregroundStyle(aqua)
                }
                Text(context.isStale ? "系统可能已暂停麦克风，轻点打开 JARVIS。" : context.state.detail)
                    .font(.footnote).foregroundStyle(.white.opacity(0.8))
                HStack(spacing: 12) {
                    if context.state.phase != "本机待命" {
                        Button(intent: EndJarvisConversationIntent()) {
                            Label("结束通话", systemImage: "phone.down.fill").frame(maxWidth: .infinity)
                        }.tint(aqua)
                    }
                    Button(intent: StopJarvisListeningIntent()) {
                        Label("关闭麦克风", systemImage: "mic.slash").foregroundStyle(.white).frame(maxWidth: .infinity)
                    }.tint(.gray)
                }.buttonStyle(.bordered).font(.subheadline)
            }
            .padding(18)
            .activityBackgroundTint(Color(red: 0.03, green: 0.07, blue: 0.11))
            .activitySystemActionForegroundColor(aqua)
            .widgetURL(URL(string: "jarvis-assistant-voice://status"))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Label("JARVIS", systemImage: "waveform").foregroundStyle(aqua) }
                DynamicIslandExpandedRegion(.trailing) { Text(context.state.phase).font(.caption) }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(spacing: 10) {
                        Text(context.isStale ? "请打开 App 检查麦克风" : context.state.detail).font(.caption)
                        Button(intent: StopJarvisListeningIntent()) { Label("关闭麦克风", systemImage: "mic.slash") }
                    }
                }
            } compactLeading: { Image(systemName: "waveform").foregroundStyle(aqua) }
            compactTrailing: { Image(systemName: context.state.phase == "本机待命" ? "moon" : "mic.fill").foregroundStyle(aqua) }
            minimal: { Image(systemName: "waveform").foregroundStyle(aqua) }
            .widgetURL(URL(string: "jarvis-assistant-voice://status"))
            .keylineTint(aqua)
        }
    }
}
