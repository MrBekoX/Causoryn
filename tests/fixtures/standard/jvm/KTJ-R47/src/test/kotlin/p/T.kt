package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertFailsWith
import kotlin.test.BeforeTest

abstract class Base {
    @Test
    fun t() {
        Sut.work()
    }
}

class T(val x: Int) : Base()
