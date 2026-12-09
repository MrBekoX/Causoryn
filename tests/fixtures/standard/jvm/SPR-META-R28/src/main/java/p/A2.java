package p;
import q.Ann;
import org.springframework.web.bind.annotation.*;
@RestController
@Ann("/base")
public class A2 {
  @GetMapping("/z")
  public String h() { return ""; }
}
