package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a5")
public class A5 {
  @L3(route = "/x")
  public String h() { return ""; }
}
