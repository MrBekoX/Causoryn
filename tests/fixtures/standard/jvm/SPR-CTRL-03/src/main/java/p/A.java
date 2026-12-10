package p;
import org.springframework.stereotype.Component;
import org.springframework.web.bind.annotation.*;

@Component
@RequestMapping("/a")
public class A {
  @GetMapping("/b") public String b() { return ""; }
}
