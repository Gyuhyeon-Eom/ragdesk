import AppKit
import CoreGraphics
import Darwin
let app = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let home = CommandLine.arguments[2]
let config = NSWorkspace.OpenConfiguration()
config.environment = ["HOME":home,"CFFIXED_USER_HOME":home]
config.createsNewApplicationInstance = true
config.activates = false
config.addsToRecentItems = false
config.promptsUserIfNeeded = false
var done=false
var ok=false
var started:NSRunningApplication?=nil
NSWorkspace.shared.openApplication(at: app, configuration: config) { running, error in
    guard let running = running else { print("LaunchServices: \(String(describing:error))");done=true;return }
    started=running
    print("LaunchServices PID \(running.processIdentifier)")
}
let deadline=Date().addingTimeInterval(14)
while !done && Date()<deadline {
  RunLoop.current.run(until:Date().addingTimeInterval(0.09))
  guard let running=started else {continue}
  if running.isTerminated {print("Launcher exited before a visible window");done=true;break}
  let windows=CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]] ?? []
  for w in windows where (w[kCGWindowOwnerPID as String] as? Int32)==running.processIdentifier && (w[kCGWindowLayer as String] as? Int)==0 {
    if let b=w[kCGWindowBounds as String] as? [String:Any],let width=b["Width"] as? Double,let height=b["Height"] as? Double,width>200,height>150 {print("PID-owned window \(Int(width))x\(Int(height))");ok=true;done=true;break}
  }
}
if let run=started, !run.isTerminated {kill(run.processIdentifier,SIGTERM)}
exit(ok ? 0 : 1)
