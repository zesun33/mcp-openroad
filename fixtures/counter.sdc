current_design counter
create_clock [get_ports clk] -name core_clock -period 1.0
set_input_delay 0.2 [get_ports rst] -clock core_clock
set_output_delay 0.2 [get_ports count] -clock core_clock
