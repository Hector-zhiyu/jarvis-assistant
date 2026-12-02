#!/usr/bin/env python3
"""Generate communication shortcuts for a locally signed iPhone build."""
import argparse
import pathlib
import plistlib
import subprocess
import tempfile
import uuid

ACTIONS = {
    "短信": ("TakeJarvisSMSIntent", "JARVIS 发送短信", "is.workflow.actions.sendmessage"),
    "邮件": ("TakeJarvisMailIntent", "JARVIS 发送邮件", "is.workflow.actions.sendemail"),
    "电话": ("TakeJarvisCallIntent", "JARVIS 拨打电话", "com.apple.mobilephone.call"),
}


def attachment(reference):
    return {"WFSerializationType": "WFTextTokenAttachment", "Value": reference}


def text_token(reference):
    return {"WFSerializationType": "WFTextTokenString", "Value": {
        "string": "\ufffc", "attachmentsByRange": {"{0, 1}": reference}}}


def workflow(kind, bundle, team):
    actions = []

    def add(identifier, output, **params):
        uid = str(uuid.uuid4()).upper()
        actions.append({"WFWorkflowActionIdentifier": identifier,
                        "WFWorkflowActionParameters": {**params, "UUID": uid}})
        return {"Type": "ActionOutput", "OutputUUID": uid, "OutputName": output}

    intent, name, system = ACTIONS[kind]
    claim = add(bundle + "." + intent, "Result", AppIntentDescriptor={
        "TeamIdentifier": team, "BundleIdentifier": bundle, "Name": "JARVIS",
        "AppIntentIdentifier": intent, "ActionRequiresAppInstallation": True
    }, ticket=text_token({"Type": "ExtensionInput"}))
    dictionary = add("is.workflow.actions.detect.dictionary", "Dictionary", WFInput=attachment(claim))

    def field(key):
        return add("is.workflow.actions.getvalueforkey", "Dictionary Value",
                   WFDictionaryKey=key, WFInput=attachment(dictionary), WFGetDictionaryValueType="Value")

    recipient = field("to")
    if kind == "短信":
        add(system, "Message", WFSendMessageActionRecipients=attachment(recipient),
            WFSendMessageContent=text_token(field("body")), ShowWhenRun=False)
    elif kind == "邮件":
        add(system, "Email", WFSendEmailActionToRecipients=attachment(recipient),
            WFSendEmailActionInputAttachments=text_token(field("body")), WFSendEmailActionSubject=text_token(field("title")),
            WFSendEmailActionShowComposeSheet=False, WFSendEmailActionSaveAsDraft=False)
    else:
        add(system, "Call", WFCallContact=attachment(recipient))
    # Return a constant to x-success rather than passing potentially sensitive output through the URL.
    add("is.workflow.actions.gettext", "Text", WFTextActionText="finished")
    return {
        "WFWorkflowName": name, "WFWorkflowActions": actions, "WFWorkflowClientVersion": "3036.0.4",
        "WFWorkflowMinimumClientVersion": 900, "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 255, "WFWorkflowIconGlyphNumber": 59768},
        "WFWorkflowImportQuestions": [], "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowInputContentItemClasses": ["WFStringContentItem"], "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": [], "WFWorkflowHasOutputFallback": False
    }


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--bundle", required=True)
    cli.add_argument("--team", required=True)
    cli.add_argument("--output-dir", type=pathlib.Path, required=True)
    args = cli.parse_args()
    args.output_dir.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory() as temp:
        for kind, (_, name, _) in ACTIONS.items():
            src = pathlib.Path(temp) / (name + ".shortcut")
            src.write_bytes(plistlib.dumps(workflow(kind, args.bundle, args.team)))
            subprocess.run(["shortcuts", "sign", "--mode", "anyone", "--input", str(src),
                            "--output", str(args.output_dir / src.name)], check=True)
