package p

import org.junit.jupiter.api.Test

abstract class StoreContract {
    internal abstract fun roundTrip()

    @Test
    internal open fun cleansUp() {
        Sut.work()
    }
}

class MemoryStoreTest : StoreContract() {
    @Test
    override fun roundTrip() {
        Sut.work()
    }

    @Test
    override fun cleansUp() {
        Sut.work()
    }
}
