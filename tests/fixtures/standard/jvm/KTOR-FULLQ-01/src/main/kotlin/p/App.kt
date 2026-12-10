package p
import io.ktor.server.application.Application
import io.ktor.server.routing.routing
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.route

fun Application.module() {
  routing {
    get("/q") { }
    route("/r") { post("/s") { } }
  }
}
