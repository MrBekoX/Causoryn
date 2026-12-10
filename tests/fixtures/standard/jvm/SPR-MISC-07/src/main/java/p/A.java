package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping(
      path = "/multi",
      produces = "text/plain"
  )
  public String multi(
      @RequestParam("q") String q,
      @RequestHeader("h") String h) { return ""; }
}
