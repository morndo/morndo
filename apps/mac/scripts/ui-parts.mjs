import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Assign the longest suites first to the lightest part (XCTest elapsed times, CI run 52603543292).
export const parts = [
  [
    "CommentCaptureTests",
    "CommentModeTests",
    "ConversationSpeedTests",
    "DraftsPageTests",
    "LaneCloseUITests",
    "LookChatCaptureTests",
    "LookDecisionCaptureTests",
    "LookGlassWalkTests",
    "LookNewLaneCaptureTests",
    "LookPagesCaptureTests",
    "ManagerChatTests",
    "NewLaneEngineTests",
    "PanelMotionTests",
    "ReduceMotionTests",
    "SettingsPageTests",
    "ShellTests",
    "SidebarGlassUITests",
    "SignInPhoneQATests",
  ],
  [
    "AccountsUsageTests",
    "FinalWalkTests",
    "LaneApprovalWholeTests",
    "LanePageTests",
    "LaneTerminalTests",
    "LaneTests",
    "LookCaptureTests",
    "LookGlassCaptureTests",
    "LookMotionCaptureTests",
    "LookRestCaptureTests",
    "LookThemeCaptureTests",
    "Round4Tests",
    "SignInLinkTests",
    "SkillsPageTests",
    "SmallestWindowTests",
  ],
  [
    "ApiKeySheetUITests",
    "BriefTests",
    "DecideTests",
    "DecisionReplyTests",
    "LaneGrantAndModelTests",
    "LaneWindowTests",
    "LetterDecisionUITests",
    "NewLaneTests",
    "OwnPagesUITests",
    "PaletteChatTests",
    "PullsPageTests",
    "Round3Tests",
    "SignInUITests",
    "SingleMainWindowTests",
    "TopicPageTests",
  ],
];

const source = fileURLToPath(new URL("../MorndoUITests/", import.meta.url));
const helpers = new Set(["GlassSupport.swift", "KeychainForget.swift", "Round3Support.swift", "Support.swift"]);

// XcodeGen includes the whole directory. Check declarations, since a class can differ from its file name.
export function checkParts(lists) {
  assert.equal(lists.length, 3);
  const remaining = new Set();
  for (const file of readdirSync(source, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".swift")) continue;
    const swift = readFileSync(join(source, file), "utf8");
    const classes = [...swift.matchAll(/\bclass\s+(\w+)\s*:\s*(?:XCTest\.)?XCTestCase\b/g)];
    assert.ok(classes.length || helpers.has(file), `Check UI test declarations in ${String(file)}`);
    for (const [, name] of classes) {
      assert.ok(!remaining.has(name), `Duplicate UI class ${name}`);
      remaining.add(name);
    }
  }
  for (const list of lists) {
    assert.ok(list.length, "Empty UI test part");
    for (const name of list) assert.ok(remaining.delete(name), `Duplicate or unknown UI test class: ${name}`);
  }
  assert.equal(remaining.size, 0, `Assign UI test classes to a part: ${[...remaining].join(", ")}`);
}

if (import.meta.main) {
  checkParts(parts);
  const part = parts[Number(process.argv[2]) - 1];
  assert.ok(part, "Expected UI part 1, 2 or 3");
  for (const name of part) console.log(`-only-testing:MorndoUITests/${name}`);
}
