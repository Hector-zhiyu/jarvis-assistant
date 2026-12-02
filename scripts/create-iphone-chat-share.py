"""Generate share-sheet shortcuts for a locally signed iPhone build."""
import argparse
import pathlib
import plistlib
import subprocess
import tempfile
import uuid


def token(value, *, text=False):
    if text:
        return {"WFSerializationType": "WFTextTokenString", "Value": {
            "string": "\ufffc", "attachmentsByRange": {"{0, 1}": value}}}
    return {"WFSerializationType": "WFTextTokenAttachment", "Value": value}


def workflow(bundle, team, is_file):
    actions = []

    def action(identifier, **params):
        uid = str(uuid.uuid4()).upper()
        actions.append({"WFWorkflowActionIdentifier": identifier, "WFWorkflowActionParameters": {**params, "UUID": uid}})
        return {"Type": "ActionOutput", "OutputUUID": uid, "OutputName": "Result"}

    options = action("is.workflow.actions.list", WFItems=[
        {"WFItemType": 0, "WFValue": value} for value in ("微信", "Telegram", "其他")])
    chosen = action("is.workflow.actions.choosefromlist", WFInput=token(options),
                    WFChooseFromListActionPrompt="这份资料来自哪个 App？", WFChooseFromListActionSelectMultiple=False)
    intent = "SaveChatFileToJarvisIntent" if is_file else "SaveChatTextToJarvisIntent"
    descriptor = {"TeamIdentifier": team, "BundleIdentifier": bundle, "Name": "JARVIS",
                  "AppIntentIdentifier": intent, "ActionRequiresAppInstallation": True}
    raw = {"Type": "ExtensionInput"}
    args = {"file": token(raw)} if is_file else {"content": token(raw, text=True)}
    saved = action(bundle+"."+intent, AppIntentDescriptor=descriptor, source=token(chosen, text=True), **args)
    action("is.workflow.actions.showresult", Text=token(saved, text=True))
    name = "JARVIS 收存聊天附件" if is_file else "JARVIS 收存聊天原文"
    classes = ["WFGenericFileContentItem", "WFPDFContentItem", "WFImageContentItem"] if is_file else ["WFStringContentItem", "WFRichTextContentItem", "WFURLContentItem"]
    return name, {"WFWorkflowName": name, "WFWorkflowActions": actions, "WFWorkflowClientVersion": "3036.0.4",
                  "WFWorkflowMinimumClientVersion": 900, "WFWorkflowMinimumClientVersionString": "900",
                  "WFWorkflowIcon": {"WFWorkflowIconStartColor": 255, "WFWorkflowIconGlyphNumber": 59768},
                  "WFWorkflowImportQuestions": [], "WFWorkflowHasShortcutInputVariables": True,
                  "WFWorkflowInputContentItemClasses": classes, "WFWorkflowOutputContentItemClasses": [],
                  "WFWorkflowTypes": ["ActionExtension"], "WFWorkflowHasOutputFallback": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--bundle", required=True)
    parser.add_argument("--team", required=True)
    parser.add_argument("--output-dir", type=pathlib.Path, required=True)
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        for is_file in (False, True):
            name, data = workflow(args.bundle, args.team, is_file)
            file = pathlib.Path(temp) / (name+".shortcut")
            file.write_bytes(plistlib.dumps(data))
            subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", str(file),
                            "--output", str(args.output_dir/file.name)], check=True)
