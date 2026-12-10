package p
import org.springframework.web.bind.annotation.GetMapping as Get
import org.springframework.web.bind.annotation.RestController

@RestController
class A {
  @Get("/x") fun x(): String = ""
}
