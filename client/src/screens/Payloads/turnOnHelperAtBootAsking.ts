import type { ConfirmOptions } from "../../components/ConfirmDialog";
import { turnOnHelperAtBoot } from "../../state/helperAtBootRuntime";
import type { Translator } from "../../state/lang";

/** Has Payload Manager start the helper at boot, with the questions that come first: its
 *  `ps5upload` folder is there already, or its boot list is off. Resolves false when the person
 *  said no; throws with the reason when it could not be done. */
export function turnOnHelperAtBootAsking(
  host: string,
  tr: Translator,
  confirm: (o: ConfirmOptions) => Promise<boolean>,
): Promise<boolean> {
  return turnOnHelperAtBoot(
    host,
    (folder) =>
      confirm({
        title: tr(
          "payloads_pm_store_confirm_title",
          { folder },
          `Replace Payload Manager's "${folder}" folder?`,
        ),
        message: tr(
          "payloads_pm_store_confirm_other",
          { folder },
          `Payload Manager already has a "${folder}" folder. Storing into it removes the other files there (an older version, usually).`,
        ),
        confirmLabel: tr(
          "payloads_pm_store",
          undefined,
          "Store in Payload Manager",
        ),
        destructive: true,
      }),
    () =>
      confirm({
        title: tr(
          "helper_boot_list_off_title",
          undefined,
          "Payload Manager's boot list is off",
        ),
        message: tr(
          "helper_boot_list_off_confirm",
          undefined,
          "While its boot list is off, Payload Manager starts nothing at boot, the helper included. Turn it on?",
        ),
        confirmLabel: tr(
          "helper_boot_turn_on_list",
          undefined,
          "Turn on the boot list",
        ),
      }),
  );
}
