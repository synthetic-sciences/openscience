import { Show, type ParentComponent } from "solid-js"
import { useParams } from "@solidjs/router"
import SkillsPage from "@/atlas/SkillsPage"
import "./skills.css"

export { skillIconFor } from "@/atlas/SkillsPage"

export const SkillsFrame: ParentComponent = (props) => (
  <section class="settings-skills" aria-label="Skills settings">
    {props.children}
  </section>
)

const Skills = () => {
  const params = useParams()
  return (
    <SkillsFrame>
      <Show when={JSON.stringify([params.dir])} keyed>
        {(scope) => <SkillsPage embedded scope={scope} />}
      </Show>
    </SkillsFrame>
  )
}

export default Skills
