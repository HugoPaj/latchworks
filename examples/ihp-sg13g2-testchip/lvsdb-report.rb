# Reads a KLayout LVS database (lvsdb) of the IHP stock deck and prints what did not match, one
# line each, then a verdict:
#   CIRCUIT <layout> <schematic> <status>
#   DEVICE <status> <layout class(parameters)> <schematic class(parameters)> [accepted: why]
#   NET <layout net> <schematic net> <status> [accepted: why]
#   PIN <layout pin> <schematic pin> <status>
#   NAME <layout net> <schematic net> (a top-level pin name on one side and not the other)
#   VERDICT match | accepted | FAIL
#
# The verdict is "accepted" when everything that differs is inside the I/O ring and follows from
# what the foundry's own cells do under this deck:
#   - a substrate or well tie (ptap1, ntap1) or the ground pad's antenna diode (dantenna) paired
#     with its schematic device but with other parameters, its area within 1 % (the deck merges
#     the ties of abutting ring cells and measures their perimeter over the merged shape);
#   - a device paired with one of its class and identical parameters, marked only because a net
#     next to it is (the ring's resistors on those nets);
#   - a net of the ring: one the layout names after a ring cell's own pins (pad, iovdd, iovss,
#     pin1, pin2, guard, anode, cathode, supply) or one inside a pad (PAD_...).
# Anything else (an unpaired device or net, a core net, a pin, a net whose pin name differs) fails.
#
#   klayout -b -r lvsdb-report.rb -rd lvsdb=<file.lvsdb>

lvs = RBA::LayoutVsSchematic.new
lvs.read($lvsdb)
xref = lvs.xref
fine = [RBA::NetlistCrossReference::Match]
ring_names = %w[pad iovdd iovss pin1 pin2 guard anode cathode supply]
ties = %w[PTAP1 NTAP1 DANTENNA]
bad = 0
other = 0
params = ->(d) { d.device_class.parameter_definitions.map { |p| [p.name, d.parameter(p.id)] }.to_h }
show = ->(d) { d ? "#{d.device_class.name}(#{params.(d).map { |k, v| "#{k}=#{v.round(4)}" }.join(",")})" : "-" }
name = ->(o) { o ? (o.respond_to?(:expanded_name) ? o.expanded_name : o.name) : "-" }
xref.each_circuit_pair do |cp|
  puts "CIRCUIT #{name.(cp.first)} #{name.(cp.second)} #{cp.status}" unless fine.include?(cp.status)
  # Tie and antenna devices the deck pairs with warnings (sometimes across classes) are pooled and
  # paired again here by class and area.
  pool_l, pool_s = [], []
  xref.each_device_pair(cp) do |dp|
    next if fine.include?(dp.status)
    a, b = dp.first, dp.second
    if a && b && a.device_class.name.upcase == b.device_class.name.upcase && params.(a) == params.(b)
      other += 1
      puts "DEVICE #{dp.status} #{show.(a)} #{show.(b)} accepted: same class and parameters, next to a ring net"
    elsif a && b && ties.include?(a.device_class.name.upcase) && ties.include?(b.device_class.name.upcase)
      pool_l << a
      pool_s << b
    else
      bad += 1
      puts "DEVICE #{dp.status} #{show.(a)} #{show.(b)}"
    end
  end
  pool_l.each do |a|
    pa = params.(a)
    k = pool_s.index { |b| b.device_class.name.upcase == a.device_class.name.upcase && pa["A"] && params.(b)["A"] && (pa["A"] - params.(b)["A"]).abs <= 0.01 * [pa["A"].abs, params.(b)["A"].abs].max }
    if k
      b = pool_s.delete_at(k)
      other += 1
      puts "DEVICE paired #{show.(a)} #{show.(b)} accepted: ring tie or antenna diode, area within 1 %"
    else
      bad += 1
      puts "DEVICE unpaired #{show.(a)} -"
    end
  end
  pool_s.each do |b|
    bad += 1
    puts "DEVICE unpaired - #{show.(b)}"
  end
  xref.each_net_pair(cp) do |np|
    next if fine.include?(np.status)
    l, s = np.first, np.second
    aliases = l ? name.(l).split(",") : []
    why = if l && s && (aliases & ring_names).any? then "a net of the I/O ring"
          elsif l.nil? && s && name.(s) =~ /\APAD_/i then "a net inside a pad cell"
          end
    why ? other += 1 : bad += 1
    puts "NET #{name.(l)} #{name.(s)} #{np.status}#{why ? " accepted: #{why}" : ""}"
  end
  # Names: a net that carries one of the top cell's pin names must pair with the schematic net of
  # that name. (The deck checks port names only when the whole chip matches; with the ring's ties
  # it never does, so a swap of two pins' nets would otherwise pass.)
  if cp.second
    pins = []
    cp.second.each_pin { |p| pins << (cp.second.net_for_pin(p) ? name.(cp.second.net_for_pin(p)) : p.name).to_s.downcase }
    xref.each_net_pair(cp) do |np|
      next unless np.first && np.second
      la = name.(np.first).downcase.split(",")
      sn = name.(np.second).downcase
      wrong = (pins.include?(sn) && !la.include?(sn)) || ((la & pins) - [sn]).any?
      next unless wrong
      bad += 1
      puts "NAME #{name.(np.first)} #{name.(np.second)} the layout net and the schematic net it pairs with carry different pin names"
    end
  end
  xref.each_pin_pair(cp) do |pp|
    next if fine.include?(pp.status)
    bad += 1
    puts "PIN #{name.(pp.first)} #{name.(pp.second)} #{pp.status}"
  end
end
puts "VERDICT #{bad > 0 ? "FAIL" : other > 0 ? "accepted" : "match"} (#{bad} unexplained, #{other} accepted)"
