package p;
import org.springframework.web.bind.annotation.*;

public class Base {
  @GetMapping("/a")
  public String find(String id) { return ""; }
}
