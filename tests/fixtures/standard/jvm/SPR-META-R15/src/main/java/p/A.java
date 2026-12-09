package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a")
public class A {
  @AdminGet public String d() { return ""; }
  @AdminGet("/x") public String x() { return ""; }
  @OtherGet("/o") public String o() { return ""; }
  @JsonGet(path = "/j") public String j() { return ""; }
}
