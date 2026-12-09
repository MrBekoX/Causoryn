package p

import kotlin.test.Test

abstract class RepositoryContract {
    @Test
    fun savesAndLoads() {
        Sut.work()
    }
}

class InMemoryRepositoryTest : RepositoryContract() {
    @Test
    fun clearsAll(size: Int) {
        Sut.work()
    }
}
