// The panel Commands that run the same in every host: the terminal panel, the
// browser panel's server, and the tests. `OpenMachine` (ssh in this terminal)
// is the terminal host's own, in src/tui/layers.ts.
import { Effect, Layer } from "effect"
import { describeFailure } from "#domain/errors"
import { Apps } from "#core/Opener"
import { Sandboxes } from "#core/Sandboxes"
import { ChangeMachineState, LaunchMachine, ListApps, ListMachines, PanelMessage, RefreshMachines } from "#panel/Panel"

export const ChangeMachineStateLive = ChangeMachineState.toLayer(
  Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    return ({ provider, id, action }) =>
      sandboxes.act({ provider, id }, action).pipe(
        Effect.match({
          onSuccess: () => PanelMessage.SucceededChangeMachineState({ ref: { provider, id }, action }),
          onFailure: (failure) =>
            PanelMessage.FailedChangeMachineState({ ref: { provider, id }, action, message: describeFailure(failure) })
        })
      )
  })
)

export const LaunchMachineLive = LaunchMachine.toLayer(
  Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    const apps = yield* Apps
    // Check first: a launch that cannot work must not wake the machine.
    return ({ provider, id, app }) =>
      Effect.gen(function*() {
        const ref = { provider, id }
        const opener = yield* apps.find(ref, app)
        yield* opener.check(ref)
        const target = yield* sandboxes.prepareSsh(ref)
        const next = yield* opener.open(ref, target)
        return { label: opener.label, next }
      }).pipe(
        Effect.match({
          onSuccess: ({ label, next }) => PanelMessage.SucceededLaunchMachine({ ref: { provider, id }, app: label, next }),
          onFailure: (failure) => PanelMessage.FailedLaunchMachine({ ref: { provider, id }, message: describeFailure(failure) })
        })
      )
  })
)

export const ListMachinesLive = ListMachines.toLayer(
  Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    return () => sandboxes.listAll
  })
)

export const ListAppsLive = ListApps.toLayer(
  Effect.gen(function*() {
    const apps = yield* Apps
    return () => Effect.succeed(apps.list)
  })
)

export const RefreshMachinesLive = RefreshMachines.toLayer(() => Effect.void)

// Needs Sandboxes and Apps.
export const sharedCommands = Layer.mergeAll(
  ChangeMachineStateLive,
  LaunchMachineLive,
  ListMachinesLive,
  ListAppsLive,
  RefreshMachinesLive
)
