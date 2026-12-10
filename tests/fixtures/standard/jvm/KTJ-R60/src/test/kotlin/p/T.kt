package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertFailsWith
import kotlin.test.BeforeTest

abstract class Contract {
    @Test
    fun evicts() {
        Sut.work()
    }

    class Nested : Contract()
}

class Other {
    @Test
    fun x() {
        Sut.work()
    }
}
