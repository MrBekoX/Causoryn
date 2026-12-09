package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a7")
public class A7 {
  @L2(value = "/x", path = "/x")
  public String h() { return ""; }
}
