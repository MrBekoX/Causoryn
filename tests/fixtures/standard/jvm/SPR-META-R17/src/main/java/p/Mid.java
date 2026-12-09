package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target({ElementType.METHOD, ElementType.ANNOTATION_TYPE})
@Retention(RetentionPolicy.RUNTIME)
@JsonGet("/fixed")
public @interface Mid {
  @AliasFor(annotation = JsonGet.class, attribute = "path")
  String[] value() default {};
}
