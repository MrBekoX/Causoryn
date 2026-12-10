package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping("/a//b") public String b() { return ""; }
}
