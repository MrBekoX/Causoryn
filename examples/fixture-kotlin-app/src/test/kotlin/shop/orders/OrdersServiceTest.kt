package shop.orders

import io.kotest.core.spec.style.FunSpec
import io.kotest.matchers.shouldBe

class OrdersServiceTest : FunSpec({
    test("create stores the item") {
        val service = OrdersService(OrderRepository())
        service.create("book") shouldBe "book"
    }

    context("listing") {
        test("list returns what was created") {
            val service = OrdersService(OrderRepository())
            service.create("pen")
            service.list().size shouldBe 1
        }
    }
})
