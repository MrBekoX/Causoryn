package p

import kotlin.test.Test

class Outer {
    private class Priv {
        @Test
        fun priv() {
            Sut.work()
        }
    }

    inner class In {
        @Test
        fun inn() {
            Sut.work()
        }
    }

    class Pub {
        @Test
        fun pub() {
            Sut.work()
        }
    }
}
