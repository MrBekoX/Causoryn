package p

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull

class ParserTest {
    @Test
    fun rejectsEmpty() = assertFailsWith<IllegalArgumentException> { Parser.parse("") }

    @Test
    fun parsesNumber() = assertNotNull(Parser.parse("1"))

    @Test
    fun keepsValue() = assertEquals(1, Parser.parse("1"))
}
