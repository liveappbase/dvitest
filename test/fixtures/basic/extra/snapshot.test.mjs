import { expect, it } from 'vitest'

it('matching snapshot', () => { expect({ a: 1 }).toMatchSnapshot() })
it('mismatching snapshot', () => { expect({ b: 2 }).toMatchSnapshot() })
