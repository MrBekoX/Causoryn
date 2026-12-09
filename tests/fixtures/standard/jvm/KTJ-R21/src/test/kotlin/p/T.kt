package p

import kotlin.test.Test

abstract class Contract {
    @Test
    fun saves() {
        Sut.work()
    }

    class InMemory : Contract()

    class Cached : Contract()
}
