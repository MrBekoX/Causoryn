package p

import kotlin.test.Test

class Holder {
    private class Priv {
        class Pub {
            @Test
            fun t() {
                Sut.work()
            }
        }
    }
}
