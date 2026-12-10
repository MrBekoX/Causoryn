package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertNotNull
import kotlin.test.assertFailsWith
import kotlin.test.BeforeTest

annotation class Inject

class T @Inject constructor() {
    @Test
    fun t() {
        Sut.work()
    }
}
