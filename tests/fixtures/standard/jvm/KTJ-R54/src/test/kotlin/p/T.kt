package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertFailsWith
import kotlin.test.BeforeTest

sealed class Contract {
    @Test
    fun evicts() {
        Sut.work()
    }

    class Nested : Contract()
}

class Top : Contract()
