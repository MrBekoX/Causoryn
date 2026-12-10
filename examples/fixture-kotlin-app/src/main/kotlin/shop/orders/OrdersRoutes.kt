package shop.orders

import io.ktor.server.application.Application
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.route
import io.ktor.server.routing.routing

fun Application.ordersModule(service: OrdersService) {
    routing {
        route("/orders") {
            get {
                service.list()
            }
            post("/create") {
                service.create("book")
            }
        }
        get("/health") {
        }
    }
}
