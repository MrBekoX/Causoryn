package p;
import org.springframework.web.bind.annotation.*;

@RestController
public class A {
  @GetMapping public String root() { return ""; }
}
