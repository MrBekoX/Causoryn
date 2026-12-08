package p
import org.springframework.web.bind.annotation.*

@RestController
class A {
  @GetMapping("""/raw/{id}""") fun x(): String = ""
}
