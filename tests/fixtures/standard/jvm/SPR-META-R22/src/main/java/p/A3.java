package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a3")
public class A3 {
  @AdminGet(value = "/z")
  public String h() { return ""; }
}
