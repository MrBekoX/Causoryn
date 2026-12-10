package com.shop.spec

import io.kotest.core.spec.style.BehaviorSpec
import io.kotest.core.spec.style.DescribeSpec
import io.kotest.core.spec.style.FunSpec
import io.kotest.core.spec.style.StringSpec

class Calc {
    fun add(a: Int, b: Int): Int = a + b
}

class CalcStringSpec : StringSpec({
    "adds" {
        Calc().add(1, 2)
    }
})

class CalcFunSpec : FunSpec({
    context("ctx") {
        test("works") {
            Calc().add(3, 4)
        }
    }
    test("top") {
    }
})

class CalcDescribeSpec : DescribeSpec({
    describe("outer") {
        describe("middle") {
            it("inner") {
                if (true) {
                    Calc().add(5, 6)
                }
            }
        }
        it("sibling") {
        }
    }
})

class CalcBehaviorSpec : BehaviorSpec({
    given("a calc") {
        `when`("adding") {
            then("it sums") {
                Calc().add(7, 8)
            }
        }
    }
})

class NotASpec : Calc() {
    fun test(name: String, body: () -> Unit) {
    }

    fun other() {
        test("not a kotest test") {
        }
    }
}
