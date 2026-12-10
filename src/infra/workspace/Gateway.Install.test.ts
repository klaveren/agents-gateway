import assert from 'node:assert'
import { describe, it } from 'node:test'
import { machineDenied } from '@infra/sandbox/Project.Sandbox'
import { gatewayInstallPaths } from './Gateway.Install'

describe('Gateway.Install', () => {
  it('⛔ B-02: o cerco de máquina fecha a mesma instalação que as ferramentas de arquivo (fonte única)', () => {
    const exec = '/Applications/Agents Gateway.app/Contents/Resources/node/bin/node'
    const denied = machineDenied(process.env, [], exec)
    for (const path of gatewayInstallPaths(exec)) assert.ok(denied.includes(path), path)
    assert.ok(gatewayInstallPaths(exec).includes('/Applications/Agents Gateway.app'))
    assert.ok(gatewayInstallPaths().includes(process.cwd()))
  })
})
