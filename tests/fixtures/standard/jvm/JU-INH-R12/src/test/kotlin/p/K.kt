package p

import kotlin.test.Test
import org.junit.jupiter.api.Nested

abstract class AbstractContractTest {
    @Test
    fun saves() { Sut.work() }
}

abstract class BaseOuterTest {
    @Nested
    inner class InMemory : AbstractContractTest() {
    }
}

class Real : BaseOuterTest()
